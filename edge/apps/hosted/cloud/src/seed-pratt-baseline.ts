import { createHash } from "node:crypto";
import { PrattOrdinaryManifest, PrattError } from "@junkyard-index/crawlers/pratt-archive";
import { PRATT_YARD } from "@junkyard-index/crawlers/pratt-yard";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { seedSourceCensusBaseline } from "./publication/source.ts";

const invalid = (message: string) => new PrattError({ operation: "source baseline", message });

await Effect.runPromise(
  Effect.gen(function* () {
    const [path, sha] = process.argv.slice(2);

    if (!path || !sha || !/^[a-f0-9]{64}$/.test(sha))
      return yield* invalid("Pass the verified ordinary Pratt manifest and its recorded SHA-256.");

    const bytes = yield* Effect.tryPromise({
      try: () => Bun.file(path).bytes(),
      catch: () => invalid("Pratt ordinary manifest is missing."),
    });

    if (createHash("sha256").update(bytes).digest("hex") !== sha)
      return yield* invalid("Pratt ordinary manifest does not have its recorded digest.");

    const { previous, startedAt } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(PrattOrdinaryManifest),
    )(new TextDecoder().decode(bytes));

    if (previous.publishedAt >= startedAt || previous.sourceRunId !== previous.runId + ":pratt")
      return yield* invalid(
        "Pratt manifest predecessor must have published before the accepted day began.",
      );
    const priorSha = createHash("sha256").update(JSON.stringify(previous)).digest("hex");
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    yield* seedSourceCensusBaseline({
      source: "pratt",
      runId: previous.sourceRunId,
      publishedAt: previous.publishedAt,
      accepted: previous.accepted,
      sha256: priorSha,
      yards: [{ code: PRATT_YARD.code, accepted: previous.accepted }],
    }).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })));

    console.log(
      JSON.stringify({
        source: "pratt",
        accepted: previous.accepted,
        publishedAt: previous.publishedAt,
      }),
    );
  }),
);
