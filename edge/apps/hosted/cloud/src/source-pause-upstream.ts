import { IngestionSource } from "@junkyard-index/inventory/source";
import {
  OwnerPauseCapture,
  ownerPausedSources,
  ownerPauseQuery,
} from "@junkyard-index/inventory/source-pause";
import { createClient } from "@vercel/flags-core";
import { Clock, Config, Effect, Redacted, Schema } from "effect";

class SourcePauseRefreshFailed extends Schema.TaggedError<SourcePauseRefreshFailed>()(
  "SourcePauseRefreshFailed",
  { upstream: Schema.Literals(["turso", "vercel-flags"]) },
) {}

const TursoResult = Schema.Struct({
  results: Schema.Tuple([
    Schema.Struct({
      type: Schema.Literal("ok"),
      response: Schema.Struct({
        type: Schema.Literal("execute"),
        result: Schema.Struct({
          rows: Schema.Tuple([
            Schema.Tuple([
              Schema.Struct({
                type: Schema.Literal("text"),
                value: Schema.fromJsonString(OwnerPauseCapture),
              }),
            ]),
          ]),
        }),
      }),
    }),
    Schema.Struct({
      type: Schema.Literal("ok"),
      response: Schema.Struct({ type: Schema.Literal("close") }),
    }),
  ]),
});

const readOwnerPauses = Effect.gen(function* () {
  const origin = yield* Config.String("SOURCE_PAUSE_TURSO_URL");
  const token = yield* Config.Redacted("SOURCE_PAUSE_TURSO_TOKEN");
  const failure = () => new SourcePauseRefreshFailed({ upstream: "turso" });

  const response = yield* Effect.tryPromise({
    try: async (signal) => {
      const url = new URL(origin.replace(/^libsql:/u, "https:"));

      if (
        url.protocol !== "https:" ||
        !url.hostname.endsWith(".turso.io") ||
        url.username ||
        url.password
      )
        throw failure();

      const response = await fetch(new URL("/v2/pipeline", url), {
        method: "POST",
        redirect: "manual",
        signal,
        headers: {
          authorization: `Bearer ${Redacted.value(token)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          requests: [
            { type: "execute", stmt: { sql: ownerPauseQuery, want_rows: true } },
            { type: "close" },
          ],
        }),
      });

      if (!response.ok) throw failure();

      return response.json();
    },
    catch: failure,
  }).pipe(Effect.timeout("12 seconds"), Effect.mapError(failure));

  const body = yield* Schema.decodeUnknownEffect(TursoResult)(response).pipe(
    Effect.mapError(failure),
  );

  return body.results[0].response.result.rows[0][0].value;
});

export const SourcePauseFlagFile = Schema.Struct({
  projectId: Schema.String,
  environment: Schema.Literal("production"),
  fetchedAt: Schema.Int,
  metrics: Schema.Struct({
    source: Schema.Literals(["remote", "in-memory"]),
    cacheStatus: Schema.Literals(["HIT", "MISS"]),
  }),
  definitions: Schema.Record(Schema.String, Schema.Unknown),
});

const EmptyObject = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.makeFilter((value) => Object.keys(value).length === 0),
);

const StaticFlag = Schema.Struct({
  variants: Schema.Array(Schema.Boolean),
  experiment: Schema.optionalKey(Schema.Never),
  environments: Schema.Struct({
    production: Schema.Union([
      Schema.Natural,
      Schema.Struct({
        fallthrough: Schema.Natural,
        rules: Schema.optionalKey(Schema.Tuple([])),
        targets: Schema.optionalKey(Schema.Array(EmptyObject)),
      }),
    ]),
  }),
});

const sourcePrefix = "ingestion-source-";

export const pauseFlagsFromDatafile = (
  project: string,
  startedAt: number,
  data: typeof SourcePauseFlagFile.Type,
) =>
  Effect.gen(function* () {
    const failure = () => new SourcePauseRefreshFailed({ upstream: "vercel-flags" });

    if (data.projectId !== project || data.fetchedAt < startedAt) return yield* failure();

    const paused: IngestionSource[] = [];

    for (const [key, value] of Object.entries(data.definitions)) {
      if (!key.startsWith(sourcePrefix)) continue;

      const source = yield* Schema.decodeUnknownEffect(IngestionSource)(
        key.slice(sourcePrefix.length),
      ).pipe(Effect.mapError(failure));

      const flag = yield* Schema.decodeUnknownEffect(StaticFlag)(value).pipe(
        Effect.mapError(failure),
      );

      const config = flag.environments.production;

      const decision =
        flag.variants[Schema.is(Schema.Natural)(config) ? config : config.fallthrough];

      if (decision === undefined) return yield* failure();

      if (!decision) paused.push(source);
    }

    return paused;
  });

const readFlagPauses = Effect.gen(function* () {
  const project = yield* Config.String("SOURCE_PAUSE_VERCEL_PROJECT_ID");
  const token = yield* Config.Redacted("SOURCE_PAUSE_VERCEL_SDK_KEY");
  const startedAt = yield* Clock.currentTimeMillis;
  const failure = () => new SourcePauseRefreshFailed({ upstream: "vercel-flags" });

  const input = yield* Effect.tryPromise({
    try: async () => {
      const client = createClient(Redacted.value(token), {
        buildStep: false,
        disableMetrics: true,
        fetch: fetch.bind(globalThis),
        polling: false,
        stream: false,
        vercel: false,
      });

      try {
        return await client.getDatafile();
      } finally {
        await client.shutdown();
      }
    },
    catch: failure,
  }).pipe(Effect.timeout("12 seconds"), Effect.mapError(failure));

  const data = yield* Schema.decodeUnknownEffect(SourcePauseFlagFile)(input).pipe(
    Effect.mapError(failure),
  );

  return yield* pauseFlagsFromDatafile(project, startedAt, data);
});

export const readIncumbentSourcePause = Effect.gen(function* () {
  const startedAt = yield* Clock.currentTimeMillis;

  const [owner, flagPaused] = yield* Effect.all([readOwnerPauses, readFlagPauses], {
    concurrency: 2,
  });

  return {
    capturedAt: Math.min(startedAt, owner.capturedAt),
    ownerPaused: ownerPausedSources(owner),
    flagPaused,
  };
});
