// Steps of the provider link monitor workflow. Each reads the database or
// provider sites on its own, so a retried step never repeats another's work.
import * as Sentry from "@sentry/nextjs";
import { db } from "~/lib/db";
import { env } from "~/env";
import { ACTIVE_INGESTION_SOURCES } from "~/lib/ingestion-source";
import { loadHiddenSources } from "~/server/source-control/hidden-sources";
import {
  ProviderLinkBrowser,
  RUN_BROWSER_BUDGET_MS,
} from "~/server/provider-links/provider-link-browser";
import { ProviderLinkAlerts } from "~/server/provider-links/provider-link-alerts";
import { ProviderLinkFetch } from "~/server/provider-links/provider-link-fetch";
import {
  ProviderLinkMonitor,
  type BrowserJudgement,
  type CheckedSource,
} from "~/server/provider-links/provider-link-monitor";
import { ProviderLinkSample } from "~/server/provider-links/provider-link-sample";
import { ProviderLinkStatus } from "~/server/provider-links/provider-link-status";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A plain step starts no new source after this long. One more source is at
 * most 3 links of 20 s plus two 10 s host gaps, so the step ends within
 * about 5.5 minutes, inside the 500 s a step started late in its function
 * has (see provider-chunk-clock.ts). */
const STEP_PLAIN_CHECKS_MS = 4 * 60_000;
/** A browser step starts no load that could end after this long. Opening
 * takes at most a minute and closing about 30 s, so the step ends within
 * about 5.5 minutes. */
const STEP_BROWSER_MS = 5 * 60_000;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Today's sample: up to three live vehicles per shown source, resolved to
 * the links their rows show. A few hundred indexed row reads. `runAt`
 * identifies the run when it is recorded; a replayed step returns the same
 * value, so a retried record step never counts the run twice. */
export async function sampleProviderLinksStep() {
  "use step";

  const now = new Date();
  const hidden = await loadHiddenSources(db, now);
  const plans = await ProviderLinkSample.load(db, {
    sources: ACTIVE_INGESTION_SOURCES,
    hidden,
    day: Math.floor(now.getTime() / DAY_MS),
  });
  return { runAt: now.getTime(), plans };
}
sampleProviderLinksStep.maxRetries = 2;

/** Plain requests for plans until the step's time is up; see `checkPlain`.
 * A retry re-requests at most this step's few dozen links. */
export async function checkProviderLinksStep(
  plans: Awaited<ReturnType<typeof sampleProviderLinksStep>>["plans"],
) {
  "use step";

  const batch = await ProviderLinkMonitor.checkPlain(
    plans,
    {
      fetchPage: (url) => ProviderLinkFetch.plain(url),
      sleep,
      now: () => Date.now(),
    },
    Date.now() + STEP_PLAIN_CHECKS_MS,
  );
  console.info("[Workflow] Provider link plain step", {
    checked: batch.checked.length,
    remaining: batch.remaining.length,
    requests: batch.requests,
  });
  return batch;
}
checkProviderLinksStep.maxRetries = 1;

/** Loads the run's browser queue from `from` in one Kernel browser, within
 * the step's time and what is left of RUN_BROWSER_BUDGET_MS. */
export async function browserCheckProviderLinksStep(
  checked: readonly CheckedSource[],
  from: number,
  browserMsUsed: number,
) {
  "use step";

  const batch = await ProviderLinkMonitor.checkInBrowser(
    checked,
    from,
    {
      openBrowser: ProviderLinkBrowser.kernel({
        apiKey: env.KERNEL_API_KEY,
        meter: ProviderLinkBrowser.kernelUsageMeter(db),
      }),
      sleep,
      now: () => Date.now(),
    },
    {
      deadline: Date.now() + STEP_BROWSER_MS,
      budgetMs: Math.max(0, RUN_BROWSER_BUDGET_MS - browserMsUsed),
    },
  );
  console.info("[Workflow] Provider link browser step", {
    from,
    next: batch.next,
    done: batch.done,
    loads: batch.loads,
    browserMsUsed: batch.browserMsUsed,
    stopped: batch.stopped,
  });
  return batch;
}
browserCheckProviderLinksStep.maxRetries = 1;

/** Records the run, one row per source, reports each source that fails the
 * status to Sentry, and returns the status it gives. Writing the same
 * `runAt` again changes nothing but the samples, and its Sentry events keep
 * their ids, so a retried step adds no events. */
export async function recordProviderLinksStep(
  checked: readonly CheckedSource[],
  judged: readonly BrowserJudgement[],
  stopped: string | null,
  runAt: number,
) {
  "use step";

  const results = ProviderLinkMonitor.finish(checked, judged, stopped);
  await ProviderLinkStatus.record(db, results, new Date(runAt));
  const report = ProviderLinkStatus.evaluate(
    await ProviderLinkStatus.load(db),
    new Date(),
  );
  ProviderLinkAlerts.send(
    ProviderLinkAlerts.forRun(report, new Date(runAt)),
    Sentry.captureEvent,
  );
  return {
    status: report.status,
    failing: report.failing,
    degraded: report.degraded,
    inconclusive: report.inconclusive,
    partial: report.partial,
  };
}
recordProviderLinksStep.maxRetries = 2;
