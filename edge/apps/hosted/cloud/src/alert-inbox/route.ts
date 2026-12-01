import { createHash, timingSafeEqual } from "node:crypto";
import { ByteSize, Clock, Config, Effect, Option, Redacted, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { captureInboxGroup } from "./capture.ts";
import { hasOracleAccess } from "../infrastructure/oracle-access.ts";
import { tickInboxWindow } from "./window.ts";

export const inboxKeyName = "PARALLEL_ALERT_TEST_INBOX_KEY";
export const inboxKey = Config.option(Config.Redacted(inboxKeyName));

const command = Schema.Struct({ action: Schema.Literals(["match", "deliver"]) });
const digest = (value: string) => createHash("sha256").update(value).digest();
const headers = { "cache-control": "private, no-store" };

export const runInboxTick = Effect.gen(function* () {
  const configured = yield* inboxKey;

  if (Option.isNone(configured)) return HttpServerResponse.empty({ status: 404, headers });
  const secret = Redacted.value(configured.value);

  if (!/^[a-f0-9]{64}$/u.test(secret) || (yield* hasOracleAccess("Bearer " + secret)))
    return HttpServerResponse.empty({ status: 503, headers });
  const request = yield* HttpServerRequest.HttpServerRequest;

  if (!timingSafeEqual(digest(request.headers["x-alert-inbox-key"] ?? ""), digest(secret)))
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
  const email = yield* captureInboxGroup("email", now);
  const discord = yield* captureInboxGroup("discord", now);

  return yield* HttpServerResponse.json({ email, discord }, { headers });
});
