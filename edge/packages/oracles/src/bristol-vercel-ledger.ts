import { createAnalytics } from "@workflow/world-vercel";
import { Clock, Config, ConfigProvider, Effect, Redacted, Schema } from "effect";
import { BristolRun, chunkName, dayMs, deliveryHorizonMs } from "./bristol-day-evidence.ts";
import { projectBristolLedger } from "./bristol-ledger-projection.ts";
import { bristolSourceRunsQuery } from "./bristol-source-runs.ts";
import { nativeBristolSteps } from "./bristol-native-steps.ts";
import { nativeBristolDeployments } from "./bristol-promotion-coverage.ts";
import { sourceWindows } from "./bristol-source-windows.ts";
import {
  readDecemberDeliveryFailures,
  verifyBristolProject,
} from "./bristol-vercel-observation.ts";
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

const sourceRuns = Effect.fnUntraced(function* (start: number, end: number) {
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

  if (rows.length > 16)
    return yield* fail("More than 16 Bristol source runs overlap the observation window.");

  return yield* Effect.forEach(rows, (raw) =>
    Effect.gen(function* () {
      const run = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BristolRun))(raw, {
        onExcessProperty: "error",
      });

      return { run, events: run.workflow ? yield* workflowMetadata(run.workflow) : [] };
    }),
  );
});

const approvedDeployments = Effect.gen(function* () {
  const pins = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Array(Schema.String.check(Schema.isPattern(/^dpl_[A-Za-z0-9]{20,64}$/u))).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(32),
      ),
    ),
  )(yield* Config.String("BRISTOL_APPROVED_DEPLOYMENTS"));

  if (new Set(pins).size !== pins.length)
    return yield* fail("Repeated Bristol production deployment pin.");

  return new Set(pins);
});

// Both halves stay at the source until the project-to-project transfer succeeds.
export const decemberBristolVercelSource = Effect.gen(function* () {
  const failedReportIds = yield* readDecemberDeliveryFailures;
  const runs = yield* sourceRuns(start, end);

  return yield* projectBristolLedger(
    { day, logUntil, capturedAt: yield* Clock.currentTimeMillis, runs, failedReportIds },
    yield* approvedDeployments,
    yield* Config.Redacted("BRISTOL_PROJECTION_HMAC_KEY"),
  );
});

type ReadNativeBristolReceipts = (
  expected: readonly { runId: string; stepId: string; attempt: number }[],
) => Promise<{
  reports: readonly { id: string; rows: number; dispatches: number }[];
  failedReportIds: readonly string[];
}>;

// The production Function supplies the native Blob adapter directly. Its input
// is derived only from independently enumerated Turso runs and workflow events.
export const forwardBristolVercelSource = (readNative: ReadNativeBristolReceipts) =>
  Effect.gen(function* () {
    yield* verifyBristolProject;
    const day = "2026-12-02";

    const start = Date.parse(day + "T00:00:00Z"),
      end = start + dayMs;

    const capturedAt = yield* Clock.currentTimeMillis;

    if (capturedAt < end + deliveryHorizonMs)
      return yield* fail(
        "The full Bristol dispatch day and its 800-second delivery horizon are still open.",
      );

    const pins = yield* nativeBristolDeployments(
      yield* Config.String("BRISTOL_NATIVE_PROMOTION_COVERAGE"),
      start,
      end + deliveryHorizonMs,
      capturedAt,
    );

    const runs = yield* sourceRuns(start, end);

    const evidence = {
      day,
      logUntil: end + deliveryHorizonMs,
      capturedAt,
      runs,
      failedReportIds: [],
    };

    const { steps, unresolved } = sourceWindows(evidence, pins, start);

    if (unresolved.size || !steps.length || steps.length > 256)
      return yield* fail(
        "Cannot establish the complete native Bristol chunk roster on approved production deployments.",
      );

    const analytics = createAnalytics();

    const expected = yield* nativeBristolSteps(runs, steps, (runId, cursor) => {
      const pagination: NonNullable<Parameters<typeof analytics.steps.list>[0]["pagination"]> = {
        limit: 100,
        sortOrder: "desc",
      };

      if (cursor !== null) pagination.cursor = cursor;

      return analytics.steps.list({ runId, pagination });
    });

    const native = yield* Effect.tryPromise({
      try: () => readNative(expected),
      catch: () =>
        fail(
          "A Bristol chunk is missing a complete private dispatch plan or terminal delivery receipt.",
        ),
    });

    return yield* projectBristolLedger(
      { ...evidence, failedReportIds: native.failedReportIds },
      pins,
      yield* Config.Redacted("BRISTOL_PROJECTION_HMAC_KEY"),
      native.reports,
    );
  });
