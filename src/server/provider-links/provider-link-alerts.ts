// Sentry events for the provider link monitor. Better Stack has no monitor
// slot left for /api/status/provider-links, so the conditions that fail that
// endpoint are reported here, the way ingestion rejections are
// (src/workflows/vehicle-observability.ts).
import { createHash } from "node:crypto";
import type * as Sentry from "@sentry/nextjs";
import type {
  ProviderLinkReport,
  StoredSourceCheck,
} from "./provider-link-status";

type SentryEvent = Parameters<typeof Sentry.captureEvent>[0];
type CaptureEvent = (event: SentryEvent) => string;

const CATEGORY = "provider-link";
const WORKFLOW = "provider-link-monitor";
const RUNBOOK = "docs/runbooks/provider-link-monitor.md";

/** A Sentry event id (32 hex characters) fixed by `key`. Sentry drops an
 * event whose id it already has, so a retried step sends nothing new. */
function eventId(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 32);
}

/** Each link's evidence, flat so Sentry's depth limit keeps every field. */
function evidence(row: StoredSourceCheck): Record<string, unknown> {
  const { detail } = row;
  if (detail.kind === "unreadable") return { detailError: detail.error };
  if (detail.kind === "skipped") return { skipped: detail.reason };
  return {
    samples: detail.samples.map((sample) => ({
      href: sample.href,
      kind: sample.kind,
      vin: sample.vin,
      location: sample.locationName,
      outcome: sample.verdict.outcome,
      reason: "reason" in sample.verdict ? sample.verdict.reason : null,
      via: sample.verdict.evidence.via,
      finalUrl: sample.verdict.evidence.finalUrl,
      status: sample.verdict.evidence.status,
      matched: sample.verdict.evidence.matched.join(", "),
      excerpt: sample.verdict.evidence.excerpt,
    })),
    unlinked: detail.unlinked.map((row) => ({
      vin: row.vin,
      location: row.locationName,
    })),
  };
}

function message(row: StoredSourceCheck): string {
  return row.outcome === "fail"
    ? `${row.source} provider links failing`
    : `${row.source} provider links ${row.outcome} ${row.streak} runs in a row`;
}

/**
 * One event per source the run at `runAt` recorded that fails the status
 * endpoint: failing, degraded two runs in a row, or inconclusive three.
 * Fingerprinted by source and outcome, so each stays one Sentry issue across
 * days. Rows from earlier runs (sources this run did not check) are left out.
 */
function forRun(report: ProviderLinkReport, runAt: Date): SentryEvent[] {
  const alerting = new Set([
    ...report.failing,
    ...report.degraded.map((entry) => entry.source),
    ...report.inconclusive.map((entry) => entry.source),
  ]);
  return report.sources
    .filter(
      (row) =>
        alerting.has(row.source) && row.checkedAt.getTime() === runAt.getTime(),
    )
    .map((row) => ({
      event_id: eventId(
        `${CATEGORY}:${runAt.toISOString()}:${row.source}:${row.outcome}`,
      ),
      message: message(row),
      level: "error",
      fingerprint: [CATEGORY, row.source, row.outcome],
      tags: {
        failure_category: CATEGORY,
        ingestion_source: row.source,
        provider_link_outcome: row.outcome,
        workflow: WORKFLOW,
      },
      extra: {
        runAt: runAt.toISOString(),
        runs: row.streak,
        since: row.since.toISOString(),
        runbook: RUNBOOK,
        ...evidence(row),
      },
    }));
}

/**
 * The event for a monitor with no run recorded in 30 hours (the endpoint's
 * `overdue`, including before the first run), or null. Its id is fixed per
 * last run and UTC day: a repeated cron call that day sends nothing new,
 * the next day's reports again.
 */
function forOverdue(report: ProviderLinkReport, now: Date): SentryEvent | null {
  if (!report.overdue) return null;
  const day = now.toISOString().slice(0, 10);
  return {
    event_id: eventId(
      `${CATEGORY}:overdue:${report.checkedAt ?? "none"}:${day}`,
    ),
    message:
      report.checkedAt === null
        ? "Provider link monitor overdue: no run recorded yet"
        : `Provider link monitor overdue: no run recorded since ${report.checkedAt}`,
    level: "error",
    fingerprint: [CATEGORY, "monitor", "overdue"],
    tags: { failure_category: CATEGORY, workflow: WORKFLOW },
    extra: {
      checkedAt: report.checkedAt,
      notChecked: report.notChecked.join(", "),
      runbook: RUNBOOK,
    },
  };
}

/** Sends each event; a Sentry error is logged, never thrown, so it cannot
 * fail the step or route that already did its work. */
function send(events: readonly SentryEvent[], capture: CaptureEvent): void {
  for (const event of events) {
    try {
      capture(event);
    } catch (error) {
      console.error(
        `Failed to report provider link event "${event.message}" to Sentry; the monitor's recorded results are unchanged`,
        error,
      );
    }
  }
}

export const ProviderLinkAlerts = { forRun, forOverdue, send } as const;
