import { createHash, timingSafeEqual } from "node:crypto";
import { ByteSize, Clock, Effect, Option, Redacted, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { captureInboxGroups } from "./capture.ts";
import { inboxKey, validInboxKey } from "./settings.ts";
import { tickInboxWindow } from "./window.ts";

const command = Schema.Struct({ action: Schema.Literals(["match", "deliver"]) });
const digest = (value: string) => createHash("sha256").update(value).digest();
const headers = { "cache-control": "private, no-store" };

export const runInboxTick = Effect.gen(function* () {
  const configured = yield* inboxKey;

  if (Option.isNone(configured)) return HttpServerResponse.empty({ status: 404, headers });

  if (!(yield* validInboxKey(configured.value)))
    return HttpServerResponse.empty({ status: 503, headers });
  const request = yield* HttpServerRequest.HttpServerRequest;

  if (
    !timingSafeEqual(
      digest(request.headers["x-alert-inbox-key"] ?? ""),
      digest(Redacted.value(configured.value)),
    )
  )
    return HttpServerResponse.empty({ status: 401, headers });

  if (new URL(request.originalUrl).search)
    return HttpServerResponse.empty({ status: 400, headers });

  const action = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(1)),
    Effect.flatMap(Schema.decodeUnknownEffect(command, { onExcessProperty: "error" })),
    Effect.option,
  );

  if (Option.isNone(action)) return HttpServerResponse.empty({ status: 400, headers });
  const now = yield* Clock.currentTimeMillis;

  if (action.value.action === "match")
    return yield* HttpServerResponse.json(yield* tickInboxWindow(now), { headers });

  return yield* HttpServerResponse.json(yield* captureInboxGroups(now), { headers });
});
