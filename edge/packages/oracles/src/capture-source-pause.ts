import { IngestionSource } from "@junkyard-index/inventory/source";
import { SourcePauseCapture } from "@junkyard-index/inventory/source-pause";
import { Clock, Effect, Schema } from "effect";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { FlagPage, readPausedFlags } from "./source-pause-flags.ts";
import { tursoReader } from "./turso-cursor.ts";

const OwnerCapture = Schema.Struct({
  capturedAt: SourcePauseCapture.fields.capturedAt,
  controls: Schema.Array(
    Schema.Struct({
      source: IngestionSource,
      ingestion: Schema.Literals(["running", "paused"]),
    }),
  ),
});

const ownerControls = Effect.gen(function* () {
  const read = yield* tursoReader;
  const frames: string[] = [];
  yield* read(
    `SELECT json_object('capturedAt', CAST(unixepoch('subsec')*1000 AS INTEGER), 'controls',
      (SELECT json_group_array(json_object('source', source, 'ingestion', ingestion)) FROM source_control))`,
    "source ingestion controls",
    (frame) => frames.push(frame),
  );

  const [capture] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.fromJsonString(OwnerCapture)]),
  )(frames);

  if (new Set(capture.controls.map(({ source }) => source)).size !== capture.controls.length)
    return yield* new CaptureFailed({
      message: "Turso returned duplicate source ingestion controls.",
    });

  return capture;
});

const flagControls = (project: string, scope: string) =>
  Effect.gen(function* () {
    const flags: (typeof FlagPage.Type.data)[number][] = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;

    do {
      const query = new URLSearchParams({ state: "active", limit: "100" });

      if (cursor !== null) query.set("cursor", cursor);
      const path = `/v2/projects/${encodeURIComponent(project)}/feature-flags/flags?${query}`;

      const invalid = () =>
        new CaptureFailed({
          message:
            "Could not read the Vercel flag inventory. Check project, team, and read access.",
        });

      const result = yield* Effect.try({
        try: () =>
          Bun.spawnSync(["vercel", "api", path, "--scope", scope, "--raw"], {
            stderr: "ignore",
            timeout: 15_000,
          }),
        catch: invalid,
      });

      if (result.exitCode !== 0) return yield* invalid();
      const raw = result.stdout.toString();

      const page = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FlagPage))(raw).pipe(
        Effect.mapError(invalid),
      );

      flags.push(...page.data);
      cursor = page.pagination.next;

      if (cursor !== null) {
        if (cursors.has(cursor)) return yield* invalid();
        cursors.add(cursor);
      }
    } while (cursor !== null);

    return yield* readPausedFlags(flags);
  });

await Effect.runPromise(
  Effect.gen(function* () {
    const [filename, project, scope] = process.argv.slice(2);

    if (!filename || !project?.startsWith("prj_") || !scope)
      return yield* new CaptureFailed({
        message: "Pass a new private capture filename, the Vercel project ID, and the Vercel team.",
      });

    const startedAt = yield* Clock.currentTimeMillis;

    const [owner, flagPaused] = yield* Effect.all([ownerControls, flagControls(project, scope)], {
      concurrency: 2,
    });

    const capture = {
      capturedAt: Math.min(startedAt, owner.capturedAt),
      ownerPaused: owner.controls
        .filter(({ ingestion }) => ingestion === "paused")
        .map(({ source }) => source),
      flagPaused,
    };

    yield* publishCapture(filename, JSON.stringify(capture));
  }),
);
