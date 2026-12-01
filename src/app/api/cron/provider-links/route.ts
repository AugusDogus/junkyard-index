import pRetry from "p-retry";
import { start } from "workflow/api";
import { env } from "~/env";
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

  const run = await pRetry(
    () => start(providerLinkMonitorWorkflow, []),
    workflowStartRetryOptions,
  );
  return Response.json(
    { message: "Provider link monitor workflow started", runId: run.runId },
    { status: 202 },
  );
}
