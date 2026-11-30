import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { candidateRequest } from "./candidate-search.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { readRecordedSearches } from "./recorded-searches.ts";
import { parseRecordedRequest } from "./replay-request.ts";

const Answer = Schema.fromJsonString(
  Schema.Struct({
    nbHits: Schema.Int,
    hits: Schema.Array(Schema.Struct({ objectID: Schema.NonEmptyString })),
  }),
);

await Effect.runPromise(
  Effect.gen(function* () {
    const corpus = process.argv[2],
      output = process.argv[3];

    if (!corpus || !output)
      return yield* new CaptureFailed({
        message: "Pass the private corpus and a new private timing filename.",
      });
    const { entries, eligible } = yield* readRecordedSearches(corpus);
    const request = yield* candidateRequest;
    const from = Date.now();

    const results = yield* Effect.forEach(
      eligible,
      (entry) =>
        Effect.gen(function* () {
          const spec = yield* parseRecordedRequest(entry.pathname, entry.requestBody);
          const { text, elapsedMs } = yield* request("/internal/search", spec);

          const answer = yield* Schema.decodeUnknownEffect(Answer)(text).pipe(
            Effect.mapError(
              () =>
                new CaptureFailed({
                  message: "The parallel Worker returned invalid search results.",
                }),
            ),
          );

          return {
            timestamp: entry.timestamp,
            signature: entry.signature,
            total: answer.nbHits,
            returned: answer.hits.length,
            bytes: Buffer.byteLength(text),
            sha256: createHash("sha256").update(text).digest("hex"),
            elapsedMs,
          };
        }),
      { concurrency: 1 },
    );

    const summary = { entries, replayed: results.length, from, to: Date.now() };
    yield* publishCapture(output, JSON.stringify({ summary, results }));
    yield* Effect.logInfo("Worker-only search replay", summary);
  }),
);
