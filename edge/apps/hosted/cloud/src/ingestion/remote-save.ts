import { Cause, Effect, Option, Schema } from "effect";
import {
  HttpClientRequest,
  type HttpClientResponse,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { isSqlError, LockTimeoutError, SqlError, UnknownError } from "effect/sql/SqlError";
import { CensusIdentity } from "../publication/contracts.ts";
import { isLockTimeoutError } from "../publication/lock-timeout.ts";
import {
  CensusReceipt,
  publishSourceCensus,
  type SaveSourceCensus,
  SourceCensusRefused,
} from "../publication/source.ts";

const SaveRequest = Schema.fromJsonString(
  Schema.Struct({
    identity: CensusIdentity,
    lockTimeoutMs: Schema.optionalKey(Schema.Int),
    scopeLaterDayToAcceptedYards: Schema.optionalKey(Schema.Boolean),
  }),
);

/** What the crawler tells apart: it waits, tries again, or gives up on the run. */
const SaveAnswer = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ outcome: Schema.Literal("saved"), receipt: CensusReceipt }),
    Schema.Struct({
      outcome: Schema.Literals(["lock_timeout", "database_error", "refused"]),
      message: Schema.String,
    }),
  ]),
);

const encodeAnswer = Schema.encodeEffect(SaveAnswer);

/** Runs one save for the crawler. A crash answers 500, and the crawler then saves by itself. */
export const saveResponse = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  if (request.method !== "POST") return HttpServerResponse.empty({ status: 404 });
  const { identity, ...options } = yield* Schema.decodeEffect(SaveRequest)(yield* request.text);

  const answer = yield* publishSourceCensus(identity, options).pipe(
    Effect.map((receipt) => ({ outcome: "saved" as const, receipt })),
    Effect.catch((error) =>
      Effect.succeed({
        outcome: !isSqlError(error)
          ? ("refused" as const)
          : isLockTimeoutError(error)
            ? ("lock_timeout" as const)
            : ("database_error" as const),
        message: String(error),
      }),
    ),
  );

  return HttpServerResponse.text(yield* encodeAnswer(answer), {
    contentType: "application/json",
  });
}).pipe(
  Effect.tapCause((cause) => Effect.logError("A crawl save did not finish", cause)),
  Effect.catchCause(() => Effect.succeed(HttpServerResponse.empty({ status: 500 }))),
);

/**
 * Saves in the Worker beside the database. A save is hundreds of queries, one after another, and
 * a crawl can run anywhere in the world.
 *
 * Without a clear answer it saves from here. That is safe even if the other save is still running
 * or has finished: the database lets one save in at a time, and a run that is already saved
 * returns its receipt.
 */
export const saveBesideDatabase =
  (
    send: (
      request: HttpClientRequest.HttpClientRequest,
    ) => Effect.Effect<HttpClientResponse.HttpClientResponse, unknown>,
  ): SaveSourceCensus =>
  (identity, options) =>
    Effect.gen(function* () {
      const answer = yield* Effect.gen(function* () {
        const body = yield* Schema.encodeEffect(SaveRequest)({
          identity,
          ...(options?.lockTimeoutMs !== undefined
            ? { lockTimeoutMs: Math.max(1, Math.floor(options.lockTimeoutMs)) }
            : undefined),
          ...(options?.scopeLaterDayToAcceptedYards !== undefined
            ? { scopeLaterDayToAcceptedYards: options.scopeLaterDayToAcceptedYards }
            : undefined),
        });

        const response = yield* send(
          HttpClientRequest.post("http://crawl-saves/save").pipe(
            HttpClientRequest.bodyText(body, "application/json"),
          ),
        );

        return yield* Schema.decodeEffect(SaveAnswer)(yield* response.text);
      }).pipe(
        Effect.asSome,
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("The save Worker gave no answer; saving from here", {
                source: identity.source,
                cause: Cause.pretty(cause).slice(0, 300),
              }).pipe(Effect.as(Option.none())),
        ),
      );

      if (Option.isNone(answer)) return yield* publishSourceCensus(identity, options);

      if (answer.value.outcome === "saved") return answer.value.receipt;
      const { outcome, message } = answer.value;

      if (outcome === "refused") return yield* new SourceCensusRefused({ message });
      const fields = { cause: message, message, operation: "save" };

      return yield* new SqlError({
        reason:
          outcome === "lock_timeout" ? new LockTimeoutError(fields) : new UnknownError(fields),
      });
    });
