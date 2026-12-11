import { ByteSize, Effect, Option, Result, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { sessionCookie } from "../account/guest-route.ts";
import type { ViewerService } from "../infrastructure/account-worker.ts";
import { Contact, fieldMessage, YardRequest } from "./input.ts";

export const formResponse = Effect.fnUntraced(function* (
  path: "/api/contact" | "/api/request-yard" | "/api/forms/email",
  account: ViewerService,
  productionWrites = false,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.originalUrl);
  // A DNS cutover must never turn a rehearsal inbox into a customer receiver.
  const host = url.hostname.replace(/\.$/u, "");

  if (!productionWrites && (host === "junkyardindex.com" || host === "www.junkyardindex.com"))
    return HttpServerResponse.empty({ status: 503 });
  const cookie = sessionCookie(request.headers.cookie) ?? "";

  if (path === "/api/forms/email") {
    if (request.method !== "GET")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET" } });
    const email = cookie ? yield* account.formEmail(cookie) : null;

    return yield* HttpServerResponse.json({ email });
  }

  if (request.method !== "POST")
    return HttpServerResponse.empty({ status: 405, headers: { allow: "POST" } });

  if (request.headers.origin && request.headers.origin !== url.origin)
    return HttpServerResponse.empty({ status: 403 });

  if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return HttpServerResponse.empty({ status: 415 });

  const body = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(32)),
    Effect.option,
  );

  if (Option.isNone(body))
    return yield* HttpServerResponse.json({ error: "Invalid input" }, { status: 400 });

  if (path === "/api/contact") {
    const input = Schema.decodeUnknownResult(Contact)(body.value);

    if (Result.isFailure(input))
      return yield* HttpServerResponse.json(
        { error: fieldMessage(input.failure) },
        { status: 400 },
      );
    yield* account.receiveContact(input.success);

    return yield* HttpServerResponse.json({ success: true });
  }

  const input = Schema.decodeUnknownResult(YardRequest)(body.value);

  if (Result.isFailure(input))
    return yield* HttpServerResponse.json({ error: fieldMessage(input.failure) }, { status: 400 });

  const id = yield* account.receiveYard(
    input.success,
    cookie,
    request.headers["cf-connecting-ip"] ?? "unknown",
  );

  return id
    ? yield* HttpServerResponse.json({ id })
    : yield* HttpServerResponse.json(
        { error: "You've submitted several requests recently. Please try again later." },
        { status: 429 },
      );
});
