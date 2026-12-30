import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Clock, Duration, Effect, Option, Predicate, Result, Schema } from "effect";
import {
  HttpClientRequest,
  type HttpClientResponse,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import {
  isSqlError,
  LockTimeoutError,
  SqlError,
  SqlErrorReason,
  StatementTimeoutError,
} from "effect/sql/SqlError";
import { CensusIdentity } from "../publication/contracts.ts";
import { isLockTimeoutError } from "../publication/lock-timeout.ts";
import { readColo } from "../publication/save-timing.ts";
import {
  CensusReceipt,
  publishSourceCensus,
  type SaveSourceCensus,
  SourceCensusRefused,
} from "../publication/source.ts";
import type { IngestionDay } from "./contracts.ts";

/** The autonomous coordinator gives a save up after 10 minutes. */
const LONGEST_SAVE_MS = 9 * 60_000;

/** So that the answer arrives before the crawler gives up. */
const ANSWER_MS = 5_000;

const SaveRequest = Schema.fromJsonString(
  Schema.Struct({
    identity: CensusIdentity,
    /** The save rolls back after this. The crawler giving up does not stop it. */
    timeLimitMs: Schema.Int,
    lockTimeoutMs: Schema.optionalKey(Schema.Int),
    scopeLaterDayToAcceptedYards: Schema.optionalKey(Schema.Boolean),
  }),
);

/** `colo` is the Cloudflare location the save ran in, or null when it is not known. */
const colo = Schema.NullOr(Schema.String);

const SaveAnswer = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ outcome: Schema.Literal("saved"), receipt: CensusReceipt, colo }),
    Schema.Struct({ outcome: Schema.Literal("refused"), message: Schema.String, colo }),
    // The whole reason, because the crawler tries some again within seconds and others after hours.
    Schema.Struct({ outcome: Schema.Literal("database_error"), reason: SqlErrorReason, colo }),
  ]),
);

const encodeAnswer = Schema.encodeEffect(SaveAnswer);

const outOfTime = (timeLimitMs: number) => {
  const message = `The save did not finish in ${timeLimitMs} ms and was rolled back.`;

  return new SqlError({
    reason: new StatementTimeoutError({ cause: message, message, operation: "save" }),
  });
};

/** This Worker cannot get into the database. The crawler, elsewhere, may be able to. */
const isShutOut = ({ reason }: SqlError) =>
  Predicate.isTagged(reason, "ConnectionError") ||
  Predicate.isTagged(reason, "AuthenticationError");

/** Runs one save for the crawler. Without a clear answer it says 500, and the crawler saves. */
export const saveResponse = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  if (request.method !== "POST") return HttpServerResponse.empty({ status: 404 });

  const { identity, timeLimitMs, ...options } = yield* Schema.decodeEffect(SaveRequest)(
    yield* request.text,
  );

  const save = publishSourceCensus(identity, options).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(timeLimitMs),
      orElse: () => Effect.fail(outOfTime(timeLimitMs)),
    }),
    Effect.map((receipt) => ({ outcome: "saved" as const, receipt })),
    Effect.catch(
      Effect.fnUntraced(function* (error) {
        if (!isSqlError(error)) return { outcome: "refused" as const, message: String(error) };

        if (isShutOut(error)) return yield* error;

        return {
          outcome: "database_error" as const,
          // Only the database's own code shows some lock timeouts, and it does not cross.
          reason: isLockTimeoutError(error)
            ? new LockTimeoutError({ cause: error.message, message: error.message })
            : error.reason,
        };
      }),
    ),
  );

  const [answer, colo] = yield* Effect.all([save, readColo], { concurrency: 2 });

  return HttpServerResponse.text(yield* encodeAnswer({ ...answer, colo }), {
    contentType: "application/json",
  });
}).pipe(
  Effect.tapCause((cause) => Effect.logError("A crawl save did not finish", cause)),
  Effect.catchCause(() => Effect.succeed(HttpServerResponse.empty({ status: 500 }))),
);

/** Sends a request to the save Worker. */
export type AskSaveWorker = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, unknown>;

const ask = Effect.fnUntraced(function* (send: AskSaveWorker, request: typeof SaveRequest.Type) {
  const body = yield* Schema.encodeEffect(SaveRequest)(request);

  const response = yield* send(
    HttpClientRequest.post("http://crawl-saves/save").pipe(
      HttpClientRequest.bodyText(body, "application/json"),
    ),
  );

  return yield* Schema.decodeEffect(SaveAnswer)(yield* response.text);
});

/** Locations within about 20 ms of the database in Virginia. */
const NEAR_DATABASE = new Set("IAD,RIC,ORF,EWR,PHL,BOS,PIT,CLT,ATL,CMH,DTW,ORD".split(","));

/** Tells someone that saves do not run beside the database. They still work, only slowly. */
export type ReportMisplacedSave = (source: IngestionSource, problem: string) => Effect.Effect<void>;

/**
 * Saves in the Worker beside the database. A save is hundreds of queries, one after another, and
 * a crawl can run anywhere in the world.
 *
 * Without a clear answer it saves from here. That is safe even if the other save is still running
 * or has finished: the database lets one save in at a time, and a run that is already saved
 * returns its receipt.
 */
export const saveBesideDatabase =
  (send: AskSaveWorker, report: ReportMisplacedSave): SaveSourceCensus =>
  (identity, options) =>
    Effect.gen(function* () {
      const { deadlineMs, lockTimeoutMs, scopeLaterDayToAcceptedYards } = options ?? {};

      const left =
        deadlineMs === undefined ? Infinity : deadlineMs - (yield* Clock.currentTimeMillis);

      const answer = yield* ask(send, {
        identity,
        timeLimitMs: Math.max(1, Math.floor(Math.min(LONGEST_SAVE_MS, left - ANSWER_MS))),
        ...(lockTimeoutMs !== undefined
          ? { lockTimeoutMs: Math.max(1, Math.floor(lockTimeoutMs)) }
          : undefined),
        ...(scopeLaterDayToAcceptedYards !== undefined
          ? { scopeLaterDayToAcceptedYards }
          : undefined),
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

      if (Option.isNone(answer)) {
        yield* report(identity.source, "The save Worker gave no answer.");

        return yield* publishSourceCensus(identity, options);
      }

      const { value } = answer;

      if (value.outcome === "refused")
        return yield* new SourceCensusRefused({ message: value.message });

      if (value.outcome === "database_error") return yield* new SqlError({ reason: value.reason });

      if (value.colo !== null && !NEAR_DATABASE.has(value.colo))
        yield* report(
          identity.source,
          `The save Worker ran in ${value.colo}, far from the database.`,
        );

      return value.receipt;
    });

const SMOKE_SOURCE: IngestionSource = "gopullit";

/** Asks for a save that no crawl made. Refusing it proves the Worker and its database work. */
export const checkSaveWorker = Effect.fnUntraced(function* (
  send: AskSaveWorker,
  day: typeof IngestionDay.Type,
) {
  const startedAt = yield* Clock.currentTimeMillis;

  const answer = yield* ask(send, {
    identity: {
      source: SMOKE_SOURCE,
      day,
      runId: `smoke-save-${day}-${startedAt}`,
      closureSha256: "0".repeat(64),
    },
    timeLimitMs: 20_000,
    lockTimeoutMs: 10_000,
  }).pipe(Effect.timeout("30 seconds"), Effect.result);

  const elapsedMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
  const runner = { source: SMOKE_SOURCE, elapsedMs };

  if (Result.isFailure(answer))
    return {
      ok: false as const,
      ...runner,
      status: 503,
      error: `Save Worker smoke got no clear answer: ${String(answer.failure).slice(0, 300)}`,
    };

  const { outcome, colo } = answer.success;
  const seen = { ...runner, ...(colo !== null ? { placement: colo } : undefined) };

  // Waiting behind a real save also proves it reaches the database.
  return outcome === "refused" ||
    (outcome === "database_error" && Predicate.isTagged(answer.success.reason, "LockTimeoutError"))
    ? { ok: true as const, ...seen, status: 200 }
    : { ok: false as const, ...seen, status: 502, error: `Save Worker smoke answered ${outcome}.` };
});
