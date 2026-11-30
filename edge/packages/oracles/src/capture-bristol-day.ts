import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { Effect, Schema } from "effect";
import {
  BristolDayEvidence,
  BristolRun,
  chunkName,
  dayMs,
  deliveryHorizonMs,
  utcStart,
  WorkflowEvent,
} from "./bristol-day-evidence.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

const failure = (message: string) => new CaptureFailed({ message });

const command = (bin: string, args: string[]) =>
  Effect.tryPromise({
    try: async () =>
      (await promisify(execFile)(bin, args, { maxBuffer: 8 * 1024 * 1024, timeout: 90_000 }))
        .stdout,
    catch: () =>
      failure(
        `Could not read ${bin === "vercel" ? "production logs" : "workflow events"}. Verify the Junkyard Index project access and repeat the capture.`,
      ),
  });

const logRow = Schema.Struct({
  environment: Schema.Literal("production"),
  message: Schema.String,
  logs: Schema.Array(Schema.Struct({ message: Schema.String })),
});

await Effect.runPromise(
  Effect.gen(function* () {
    const [day, path] = process.argv.slice(2);
    const from = day ? utcStart(day) : null;

    if (!day || !path || from === null || from >= Date.now())
      return yield* failure("Pass a UTC date and new private output filename.");

    const end = from + dayMs,
      capturedAt = Date.now();

    const logUntil = Math.min(end + deliveryHorizonMs, capturedAt);
    const read = yield* tursoReader;
    // Probe one more than the capture limit. The inner pass touches only the covering
    // Bristol index and includes earlier runs that could have remained open into the day.
    const raws: string[] = [];
    yield* read(
      `SELECT json_object('runId',s.run_id,'sourceRunId',s.id,'workflow',r.workflow_run_id,
    'startedAt',s.started_at,'completedAt',s.completed_at,'publishedAt',r.inventory_published_at,
    'status',s.status,'acceptance',s.acceptance_status,'pages',s.pages_processed,'vehicles',s.unique_vehicles)
    FROM ingestion_source_run s INDEXED BY ingestion_source_run_source_started_at_idx
    LEFT JOIN ingestion_run r ON r.id=s.run_id
    WHERE s.source='alshned' AND s.started_at<${end}
    AND (s.completed_at IS NULL OR s.completed_at>=${from}) LIMIT 17`,
      "Bristol UTC source runs",
      (line) => raws.push(line),
    );

    if (raws.length > 16)
      return yield* failure(
        "More than 16 Bristol runs overlap the day. Inspect the source ledger before fetching workflow histories.",
      );
    const workflowBin = resolve(import.meta.dirname, "../../../../node_modules/.bin/workflow");

    const runs = yield* Effect.forEach(raws, (raw) =>
      Effect.gen(function* () {
        const run = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BristolRun))(raw);

        if (!run.workflow) return { run, events: [] };

        const bytes = yield* command(workflowBin, [
          "inspect",
          "events",
          "--run",
          run.workflow,
          "--backend",
          "vercel",
          "--env",
          "production",
          "--project",
          "junkyard-index",
          "--team",
          "augies-projects",
          "--limit",
          "100",
          "--all",
          "--json",
        ]);

        const events = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Array(WorkflowEvent)),
        )(bytes);

        if (
          events.some((e) => e.runId !== run.workflow) ||
          new Set(events.map((e) => e.eventId)).size !== events.length
        )
          return yield* failure(
            "Workflow history contains a duplicate or a different run identity. Recheck the source-run attachment.",
          );

        return {
          run,
          events: events.filter((e) => e.eventType.startsWith("run_") || e.stepName === chunkName),
        };
      }),
    );

    const logText = yield* command("vercel", [
      "logs",
      "--project",
      "junkyard-index",
      "--scope",
      "augies-projects",
      "--environment",
      "production",
      "--no-branch",
      "--json",
      "--since",
      new Date(from).toISOString(),
      "--until",
      new Date(logUntil).toISOString(),
      "--query",
      "Crawl evidence delivery failed for alshned",
      "--limit",
      "1000",
    ]);

    const lines = logText.trim() ? logText.trim().split("\n") : [];

    if (lines.length >= 1000)
      return yield* failure(
        "The Vercel log query reached its result cap. Split the log capture before closing this day.",
      );
    const failedReportIds = new Set<string>();

    for (const line of lines) {
      const row = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(logRow))(line);

      for (const m of [row.message, ...row.logs.map((l) => l.message)]) {
        if (!m.includes("Crawl evidence delivery failed for alshned,")) continue;

        const id = /Crawl evidence delivery failed for alshned, report ([0-9a-f-]{36}) \(/u.exec(
          m,
        )?.[1];

        if (!id)
          return yield* failure(
            "A Bristol delivery failure was logged without a readable report ID. Inspect the complete log.",
          );
        failedReportIds.add(id);
      }
    }

    yield* publishCapture(
      path,
      yield* Schema.encodeEffect(Schema.fromJsonString(BristolDayEvidence))({
        day,
        capturedAt,
        logUntil,
        runs,
        failedReportIds: [...failedReportIds],
      }),
    );
    yield* Effect.logInfo("Captured Bristol source-run evidence", {
      day,
      runs: runs.length,
      loggedFailures: failedReportIds.size,
    });
  }),
);
