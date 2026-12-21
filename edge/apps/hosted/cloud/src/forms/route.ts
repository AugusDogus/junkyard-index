import { ByteSize, Effect, Option, Result, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { sessionCookie } from "../account/guest-route.ts";
import type { ViewerService } from "../infrastructure/account-worker.ts";
import { PartPullRequest, ProWaitlist, PullerApplication } from "./demand-input.ts";
import { Contact, fieldMessage, YardRequest } from "./input.ts";

export type FormPath =
  | "/api/contact"
  | "/api/request-yard"
  | "/api/pro-waitlist"
  | "/api/part-pull-request"
  | "/api/puller-signup"
  | "/api/forms/email";

const rateLimitedMessage = "You've submitted several requests recently. Please try again later.";

const respondId = (id: string | null) =>
  id
    ? HttpServerResponse.json({ id })
    : HttpServerResponse.json({ error: rateLimitedMessage }, { status: 429 });

export type FormReceiver = Pick<
  ViewerService,
  | "formEmail"
  | "receiveContact"
  | "receiveYard"
  | "receiveProWaitlist"
  | "receivePartPullRequest"
  | "receivePullerApplication"
>;

export const formResponse = Effect.fnUntraced(function* (
  path: FormPath,
  account: FormReceiver,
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

  const ip = request.headers["cf-connecting-ip"] ?? "unknown";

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

  if (path === "/api/request-yard") {
    const input = Schema.decodeUnknownResult(YardRequest)(body.value);

    if (Result.isFailure(input))
      return yield* HttpServerResponse.json(
        { error: fieldMessage(input.failure) },
        { status: 400 },
      );

    return yield* respondId(yield* account.receiveYard(input.success, cookie, ip));
  }

  if (path === "/api/pro-waitlist") {
    const input = Schema.decodeUnknownResult(ProWaitlist)(body.value);

    if (Result.isFailure(input))
      return yield* HttpServerResponse.json(
        { error: fieldMessage(input.failure) },
        { status: 400 },
      );

    return yield* respondId(yield* account.receiveProWaitlist(input.success, cookie, ip));
  }

  if (path === "/api/part-pull-request") {
    const input = Schema.decodeUnknownResult(PartPullRequest)(body.value);

    if (Result.isFailure(input))
      return yield* HttpServerResponse.json(
        { error: fieldMessage(input.failure) },
        { status: 400 },
      );

    return yield* respondId(yield* account.receivePartPullRequest(input.success, cookie, ip));
  }

  const input = Schema.decodeUnknownResult(PullerApplication)(body.value);

  if (Result.isFailure(input))
    return yield* HttpServerResponse.json({ error: fieldMessage(input.failure) }, { status: 400 });

  return yield* respondId(yield* account.receivePullerApplication(input.success, cookie, ip));
});
