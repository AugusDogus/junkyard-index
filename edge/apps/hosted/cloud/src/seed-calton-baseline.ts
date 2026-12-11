import { createHash } from "node:crypto";
import {
  CaltonOrdinaryManifest,
  InvalidCaltonArchive,
} from "@junkyard-index/crawlers/calton-ordinary";
import { CALTON_YARD } from "@junkyard-index/crawlers/calton-yard";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { seedSourceCensusBaseline } from "./publication/source.ts";

const invalid = (message: string) => new InvalidCaltonArchive({ message });

await Effect.runPromise(
  Effect.gen(function* () {
    const [path, sha] = process.argv.slice(2);

    if (!path || !sha || !/^[a-f0-9]{64}$/.test(sha))
      return yield* invalid("Pass the verified ordinary Calton manifest and its recorded SHA-256.");

    const bytes = yield* Effect.tryPromise({
      try: () => Bun.file(path).bytes(),
      catch: () => invalid("Calton ordinary manifest is missing."),
    });

    if (createHash("sha256").update(bytes).digest("hex") !== sha)
      return yield* invalid("Calton ordinary manifest does not have its recorded digest.");

    const { predecessor, startedAt } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(CaltonOrdinaryManifest),
    )(new TextDecoder().decode(bytes));

    if (predecessor.publishedAt >= startedAt)
      return yield* invalid(
        "Calton manifest predecessor must have published before the accepted day began.",
      );
    const priorSha = createHash("sha256").update(JSON.stringify(predecessor)).digest("hex");
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    yield* seedSourceCensusBaseline({
      source: "calton",
      runId: predecessor.sourceRunId,
      publishedAt: predecessor.publishedAt,
      accepted: predecessor.accepted,
      sha256: priorSha,
      yards: [{ code: CALTON_YARD.code, accepted: predecessor.accepted }],
    }).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })));

    console.log(
      JSON.stringify({
        source: "calton",
        accepted: predecessor.accepted,
        publishedAt: predecessor.publishedAt,
      }),
    );
  }),
);
