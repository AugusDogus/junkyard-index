import { ByteSize, Config, Effect, Option, type Redacted } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { applyPolarEvent, replayFencedPolarEvent } from "./polar-apply.ts";
import { sandboxWebhook, verifyPolarDelivery } from "./polar-shadow.ts";

export const livePolarWebhookKey = "POLAR_WEBHOOK_SECRET";
export const livePolarWebhook = Config.option(Config.Redacted(livePolarWebhookKey));

const empty = (status: number) =>
  HttpServerResponse.empty({
    status,
    headers: { "cache-control": "private, no-store" },
  });

const receiveWithSecret = (apply: typeof applyPolarEvent) =>
  Effect.fnUntraced(function* (secret: Option.Option<Redacted.Redacted<string>>) {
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

    return yield* apply(event.value).pipe(
      Effect.as(empty(204)),
      Effect.catchTag("PolarConflict", () => Effect.succeed(empty(409))),
    );
  });

export const receiveShadowDelivery = sandboxWebhook.pipe(
  Effect.flatMap(receiveWithSecret(applyPolarEvent)),
);

export const receiveLivePolarWebhook = livePolarWebhook.pipe(
  Effect.flatMap(receiveWithSecret(replayFencedPolarEvent)),
);
