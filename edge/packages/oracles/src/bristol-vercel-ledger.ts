import { createAnalytics } from "@workflow/world-vercel";
import { Clock, Config, ConfigProvider, Effect, Redacted, Schema } from "effect";
import { BristolRun, chunkName } from "./bristol-day-evidence.ts";
import { projectBristolLedger } from "./bristol-ledger-projection.ts";
import { bristolSourceRunsQuery } from "./bristol-source-runs.ts";
import { readDecemberDeliveryFailures } from "./bristol-vercel-observation.ts";
import { CaptureFailed } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

const fail = (message: string) => new CaptureFailed({ message });

const day = "2026-12-01",
  start = Date.parse(day + "T00:00:00Z"),
  end = Date.parse("2026-12-02T00:00:00Z");

const logUntil = Date.parse("2026-12-02T00:13:20Z");

// No proxy, CLI config, workflow payload or input from the requester.
// The native workflow server authenticates the current production deployment.
const workflowMetadata = Effect.fnUntraced(function* (run: string) {
  if (
    process.env.VERCEL_WORKFLOW_SERVER_URL &&
    process.env.VERCEL_WORKFLOW_SERVER_URL !== "https://vercel-workflow.com"
  )
    return yield* fail("Use the production Vercel workflow origin for this observation.");
  const analytics = createAnalytics();

  const events = [],
    ids = new Set<string>(),
    cursors = new Set<string>();

  let cursor: string | null = null;

  do {
    const pagination: NonNullable<Parameters<typeof analytics.events.list>[0]["pagination"]> = {
      sortOrder: "desc",
      limit: 100,
    };

    if (cursor !== null) pagination.cursor = cursor;

    const page = yield* Effect.tryPromise({
      try: () =>
        analytics.events.list({
          runId: run,
          pagination,
        }),
      catch: () =>
        fail("Could not read the complete native Vercel workflow metadata for the Bristol run."),
    });

    for (const e of page.data) {
      if (e.runId !== run || ids.has(e.eventId) || ids.size >= 10_000)
        return yield* fail(
          "The Vercel workflow metadata repeated, exceeded its limit or belonged to another run.",
        );
      ids.add(e.eventId);

      if (!e.eventType.startsWith("run_") && e.stepName !== chunkName) continue;
      events.push({
        runId: e.runId,
        eventId: e.eventId,
        eventType: e.eventType,
        correlationId: e.correlationId ?? null,
        deploymentId: e.deploymentId,
        stepName: e.stepName ?? null,
        createdAt: e.createdAt.toISOString(),
      });
    }

    if (!page.hasMore) break;

    if (!page.cursor || cursors.has(page.cursor) || page.data.length === 0 || cursors.size >= 99)
      return yield* fail("The native Vercel workflow metadata returned an incomplete cursor.");
    cursor = page.cursor;
    cursors.add(cursor);
  } while (cursor);

  return events;
});

// Both halves stay at the owner until the direct project-to-project delivery
// succeeds. Only the signed ledger may leave for the Boat judge.
export const decemberBristolVercelSource = Effect.gen(function* () {
  // Prove project log access before reading Turso or the workflow histories.
  const failedReportIds = yield* readDecemberDeliveryFailures;

  const address = yield* Config.String("BRISTOL_TURSO_DATABASE_URL"),
    token = yield* Config.Redacted("BRISTOL_TURSO_READ_TOKEN");

  const read = yield* tursoReader.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        TURSO_DATABASE_URL: address,
        TURSO_AUTH_TOKEN: Redacted.value(token),
      }),
    ),
  );

  const rows: string[] = [];
  yield* read(bristolSourceRunsQuery(start, end), "Bristol December project source runs", (v) =>
    rows.push(v),
  );

  if (rows.length > 16) return yield* fail("More than 16 Bristol source runs overlap December 1.");

  const runs = yield* Effect.forEach(rows, (raw) =>
    Effect.gen(function* () {
      const run = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BristolRun))(raw, {
        onExcessProperty: "error",
      });

      return { run, events: run.workflow ? yield* workflowMetadata(run.workflow) : [] };
    }),
  );

  const pin = yield* Schema.decodeUnknownEffect(
    Schema.String.check(Schema.isPattern(/^dpl_[A-Za-z0-9]{20,64}$/u)),
  )(yield* Config.String("BRISTOL_APPROVED_DEPLOYMENT_ID"));

  return yield* projectBristolLedger(
    { day, logUntil, capturedAt: yield* Clock.currentTimeMillis, runs, failedReportIds },
    new Set([pin]),
    yield* Config.Redacted("BRISTOL_PROJECTION_HMAC_KEY"),
  );
});
