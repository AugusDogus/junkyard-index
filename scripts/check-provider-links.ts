// Runs the provider link monitor's checks once from this machine and writes a
// report, without recording anything: the database is only read (the same
// sample the daily workflow takes) and Kernel browser time is not written to
// kernel_browser_usage, so keep --browser-seconds small.
//
//   SKIP_ENV_VALIDATION=1 TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... \
//   KERNEL_API_KEY=... bun scripts/check-provider-links.ts --out <dir> \
//     [--sources pyp,row52] [--browser-seconds 240]
//
// See docs/runbooks/provider-link-monitor.md.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { db } from "~/lib/db";
import {
  ACTIVE_INGESTION_SOURCES,
  isIngestionSource,
} from "~/lib/ingestion-source";
import {
  ProviderLinkBrowser,
  RUN_BROWSER_BUDGET_MS,
} from "~/server/provider-links/provider-link-browser";
import { ProviderLinkFetch } from "~/server/provider-links/provider-link-fetch";
import { ProviderLinkMonitor } from "~/server/provider-links/provider-link-monitor";
import { ProviderLinkSample } from "~/server/provider-links/provider-link-sample";
import type { SourceResult } from "~/server/provider-links/provider-link-status";
import { loadHiddenSources } from "~/server/source-control/hidden-sources";

function argument(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

function summary(result: SourceResult): string {
  if (result.detail.kind === "skipped")
    return `skipped: ${result.detail.reason}`;
  return [
    ...result.detail.samples.map(({ verdict, kind, href }) => {
      const reason = verdict.outcome === "pass" ? "" : ` ${verdict.reason}`;
      const { evidence } = verdict;
      return `${verdict.outcome}${reason} [${kind}, ${evidence.via}, ${evidence.status ?? "-"}] ${href} -> ${evidence.finalUrl ?? "-"} matched=${evidence.matched.join("+") || "none"} "${evidence.excerpt.replaceAll("|", "/").slice(0, 120)}"`;
    }),
    ...result.detail.unlinked.map(
      ({ vin, locationCode }) =>
        `fail no_provider_link ${vin} at ${locationCode}`,
    ),
  ].join("<br>");
}

const out = argument("--out");
if (out === undefined) {
  console.error(
    "Pass --out <directory> for the report. Nothing was read or requested.",
  );
  process.exit(2);
}
const only = argument("--sources")?.split(",");
const sources = ACTIVE_INGESTION_SOURCES.filter(
  (source) => only === undefined || only.includes(source),
);
for (const name of only ?? []) {
  if (!isIngestionSource(name)) {
    console.error(`--sources names ${name}, which is not an ingestion source.`);
    process.exit(2);
  }
}
const browserBudgetMs =
  Number(
    argument("--browser-seconds") ?? String(RUN_BROWSER_BUDGET_MS / 1_000),
  ) * 1_000;

const startedAt = Date.now();
const now = new Date(startedAt);
const hidden = await loadHiddenSources(db, now);
const plans = await ProviderLinkSample.load(db, {
  sources,
  hidden,
  day: Math.floor(startedAt / (24 * 60 * 60 * 1000)),
});
console.info(
  `Sampled ${plans.length} sources in ${Date.now() - startedAt} ms; checking.`,
);
const clock = {
  sleep: (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};
const plain = await ProviderLinkMonitor.checkPlain(
  plans,
  { ...clock, fetchPage: (url) => ProviderLinkFetch.plain(url) },
  Number.POSITIVE_INFINITY,
);
const browser = await ProviderLinkMonitor.checkInBrowser(
  plain.checked,
  0,
  {
    ...clock,
    openBrowser: ProviderLinkBrowser.kernel({
      apiKey: process.env.KERNEL_API_KEY,
      meter: ProviderLinkBrowser.unrecordedMeter,
    }),
  },
  { deadline: Number.POSITIVE_INFINITY, budgetMs: browserBudgetMs },
);
const batch = {
  results: ProviderLinkMonitor.finish(
    plain.checked,
    browser.judged,
    browser.stopped,
  ),
  requests: { plain: plain.requests, browser: browser.loads },
  browserQueue: ProviderLinkMonitor.browserQueue(plain.checked).length,
  browserStopped: browser.stopped,
  browserMsUsed: browser.browserMsUsed,
};
const runtimeMs = Date.now() - startedAt;

mkdirSync(out, { recursive: true });
writeFileSync(
  join(out, "report.json"),
  `${JSON.stringify({ startedAt: now.toISOString(), runtimeMs, ...batch }, null, 2)}\n`,
);
const counts = new Map<string, number>();
for (const result of batch.results)
  counts.set(result.outcome, (counts.get(result.outcome) ?? 0) + 1);
writeFileSync(
  join(out, "report.md"),
  [
    `# Provider link check ${now.toISOString()}`,
    "",
    `Runtime ${Math.round(runtimeMs / 1000)} s; ${batch.requests.plain} plain requests, ${batch.requests.browser} of ${batch.browserQueue} queued browser loads, ${Math.round(batch.browserMsUsed / 1000)} browser-seconds${batch.browserStopped === null ? "" : ` (stopped: ${batch.browserStopped})`}.`,
    `Outcomes: ${[...counts].map(([outcome, count]) => `${outcome} ${count}`).join(", ")}.`,
    "",
    "| Source | Outcome | Samples |",
    "| --- | --- | --- |",
    ...batch.results.map(
      (result) =>
        `| ${result.source} | ${result.outcome} | ${summary(result)} |`,
    ),
    "",
  ].join("\n"),
);
console.info(
  `Done in ${Math.round(runtimeMs / 1000)} s: ${[...counts].map(([outcome, count]) => `${outcome} ${count}`).join(", ")}. Report in ${out}.`,
);
