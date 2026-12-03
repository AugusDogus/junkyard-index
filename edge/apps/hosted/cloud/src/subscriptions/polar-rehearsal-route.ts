import { ByteSize, Config, Effect, Option, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { SqlError } from "effect/sql/SqlError";
import type { PolarConflict, PolarEvent } from "./polar-event.ts";
import { verifyPolarDelivery } from "./polar-delivery.ts";

export const polarRehearsalPath = "/internal/polar/rehearsal";
export const polarRehearsalSignerName = "PARALLEL_POLAR_REHEARSAL_SIGNER";

export const polarRehearsalSigner = Config.option(
  Config.schema(
    Schema.Redacted(Schema.String.check(Schema.isMinLength(32))),
    polarRehearsalSignerName,
  ),
);

const reply = (status: number) =>
  HttpServerResponse.empty({ status, headers: { "cache-control": "private, no-store" } });

export const receivePolarRehearsal = <R>(
  replay: (event: PolarEvent) => Effect.Effect<string, PolarConflict | SqlError, R>,
) =>
  Effect.gen(function* () {
    const secret = yield* polarRehearsalSigner;

    if (Option.isNone(secret)) return reply(404);
    const request = yield* HttpServerRequest.HttpServerRequest;

    const body = yield* request.arrayBuffer.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.mebibytes(1)),
      Effect.option,
    );

    if (Option.isNone(body)) return reply(400);

    const delivery = yield* verifyPolarDelivery(body.value, request.headers, secret.value).pipe(
      Effect.option,
    );

    if (Option.isNone(delivery)) return reply(400);

    if (!delivery.value) return reply(204);

    return yield* replay(delivery.value).pipe(
      Effect.as(reply(204)),
      Effect.catchTag("PolarConflict", () => Effect.succeed(reply(409))),
    );
  }).pipe(Effect.catch(() => Effect.succeed(reply(503))));
