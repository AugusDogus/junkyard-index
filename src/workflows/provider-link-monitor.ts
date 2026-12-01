import { createHook } from "workflow";
import type {
  BrowserJudgement,
  CheckedSource,
} from "~/server/provider-links/provider-link-monitor";
import {
  browserCheckProviderLinksStep,
  checkProviderLinksStep,
  recordProviderLinksStep,
  sampleProviderLinksStep,
} from "./provider-link-monitor-steps";

const PROVIDER_LINK_MONITOR_TOKEN = "provider-link-monitor";

/**
 * The daily provider link monitor (docs/runbooks/provider-link-monitor.md):
 * samples live vehicles per shown source, checks the links their rows show
 * with plain requests in steps that each fit a function, then loads the
 * links a plain request could not judge in a Kernel browser (each source's
 * first such link before any second, across the whole run), and records the
 * latest result per source for /api/status/provider-links. One run at a time.
 */
export async function providerLinkMonitorWorkflow() {
  "use workflow";

  using monitor = createHook({ token: PROVIDER_LINK_MONITOR_TOKEN });
  const active = await monitor.getConflict();
  if (active) {
    return { status: "deduplicated" as const, activeRunId: active.runId };
  }

  const sampled = await sampleProviderLinksStep();
  let plans = sampled.plans;
  const checked: CheckedSource[] = [];
  while (plans.length > 0) {
    const batch = await checkProviderLinksStep(plans);
    checked.push(...batch.checked);
    plans = [...batch.remaining];
  }

  const judged: BrowserJudgement[] = [];
  let next = 0;
  let browserMsUsed = 0;
  let stopped: string | null = null;
  for (;;) {
    const batch = await browserCheckProviderLinksStep(
      checked,
      next,
      browserMsUsed,
    );
    judged.push(...batch.judged);
    next = batch.next;
    browserMsUsed += batch.browserMsUsed;
    stopped = batch.stopped;
    if (batch.done || stopped !== null) break;
  }

  const recorded = await recordProviderLinksStep(
    checked,
    judged,
    stopped,
    sampled.runAt,
  );
  return {
    status: "completed" as const,
    sources: checked.length,
    browserLoads: next,
    browserMsUsed,
    health: recorded.status,
    failing: recorded.failing,
    degraded: recorded.degraded,
    inconclusive: recorded.inconclusive,
    partial: recorded.partial,
  };
}
