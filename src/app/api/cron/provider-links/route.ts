import * as Sentry from "@sentry/nextjs";
import pRetry from "p-retry";
import { start } from "workflow/api";
import { env } from "~/env";
import { db } from "~/lib/db";
import { retryTursoRead } from "~/lib/turso-read-retry";
import { ProviderLinkAlerts } from "~/server/provider-links/provider-link-alerts";
import { ProviderLinkStatus } from "~/server/provider-links/provider-link-status";
import { hasValidCronAuthorization } from "~/server/workflows/cron-authorization";
import { workflowStartRetryOptions } from "~/server/workflows/start-retry";
import { providerLinkMonitorWorkflow } from "~/workflows/provider-link-monitor";

// Daily, after the day's ingestion pass: checks that the provider links on
// vehicle rows still reach their vehicle or yard search page. See
// docs/runbooks/provider-link-monitor.md.
export async function GET(request: Request) {
  if (
    !hasValidCronAuthorization(
      request.headers.get("authorization"),
      env.CRON_SECRET,
    )
  ) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  await reportOverdueRun();
  const run = await pRetry(
    () => start(providerLinkMonitorWorkflow, []),
    workflowStartRetryOptions,
  );
  return Response.json(
    { message: "Provider link monitor workflow started", runId: run.runId },
    { status: 202 },
  );
}

/** Reports to Sentry when no run was recorded in 30 hours (the status
 * endpoint's `overdue`). Reads the ~100 rows once; a failed read is logged
 * and today's run still starts. */
async function reportOverdueRun(): Promise<void> {
  const now = new Date();
  try {
    const report = ProviderLinkStatus.evaluate(
      await retryTursoRead(() => ProviderLinkStatus.load(db)),
      now,
    );
    const event = ProviderLinkAlerts.forOverdue(report, now);
    if (event) ProviderLinkAlerts.send([event], Sentry.captureEvent);
  } catch (error) {
    console.error(
      "Provider link overdue check could not read provider_link_check; an overdue monitor is not reported today, and today's run still starts",
      error,
    );
  }
}
