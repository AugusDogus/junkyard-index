import { ByteSize, Effect, Option } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { applyPolarEvent } from "./polar-apply.ts";
import { sandboxWebhook, verifyPolarDelivery } from "./polar-shadow.ts";

const empty = (status: number) =>
  HttpServerResponse.empty({
    status,
    headers: { "cache-control": "private, no-store" },
  });

export const receiveShadowDelivery = Effect.gen(function* () {
  const secret = yield* sandboxWebhook;

  if (Option.isNone(secret)) return empty(404);

  const request = yield* HttpServerRequest.HttpServerRequest;

  const bytes = yield* request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.mebibytes(1)),
    Effect.option,
  );

  if (Option.isNone(bytes)) return empty(400);

  const event = yield* verifyPolarDelivery(bytes.value, request.headers, secret.value).pipe(
    Effect.option,
  );

  if (Option.isNone(event)) return empty(400);

  if (!event.value) return empty(204);

  return yield* applyPolarEvent(event.value).pipe(
    Effect.as(empty(204)),
    Effect.catchTag("PolarConflict", () => Effect.succeed(empty(409))),
  );
});
