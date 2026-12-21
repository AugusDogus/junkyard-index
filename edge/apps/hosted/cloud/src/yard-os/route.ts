import {
  CreateYardInviteInput,
  CreateYardProfileInput,
  CrushVehicleInput,
  MoveVehicleRowInput,
  PublishVehicleInput,
  RestoreVehicleInput,
  RevokeYardInviteInput,
  RevokeYardMemberInput,
} from "@junkyard-index/hosted-cloud-web/yard-os";
import { ByteSize, Effect, Option, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { ViewerService } from "../infrastructure/account-worker.ts";
import type { DonorPhotoWriter } from "../photos/donor-photo-write.ts";
import {
  crushYardOsVehicle,
  moveYardOsVehicleRow,
  publishYardOsVehicle,
  restoreYardOsVehicle,
  YardOsPublishError,
} from "./publish.ts";
import {
  acceptYardInvite,
  createYardInvite,
  createYardProfile,
  previewYardInvite,
  readYardOsWorkspace,
  requireYardAccess,
  revokeYardInvite,
  revokeYardMember,
  uploadYardOsPhoto,
  YardOsAccessError,
  type YardOsOperator,
} from "./service.ts";

const NO_INDEX_HEADERS = {
  "cache-control": "private, no-store",
  "x-robots-tag": "noindex, nofollow",
} as const;

const jsonResponse = <T>(body: T, status = 200) =>
  HttpServerResponse.json(body, { status, headers: NO_INDEX_HEADERS });

const errorJson = (message: string, status: number) =>
  HttpServerResponse.json({ error: message }, { status, headers: NO_INDEX_HEADERS });

const resolveOperatorFromRequest = (
  cookie: string | undefined,
  account: ViewerService,
): Effect.Effect<YardOsOperator | null> => {
  if (!cookie) return Effect.succeed(null);

  return account.resolveOperator(cookie).pipe(Effect.orElseSucceed(() => null));
};

const handleKnownError = (error: YardOsAccessError | YardOsPublishError) =>
  errorJson(error.message, error.status);

const parseJsonBody = <A>(schema: Schema.Decoder<A>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;

    return yield* request.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(128)),
      Effect.flatMap((raw) => Schema.decodeUnknownEffect(schema)(raw)),
      Effect.option,
    );
  });

export const handleYardOsApiRequest = Effect.fnUntraced(function* (
  url: URL,
  account: ViewerService,
  photoBucket: DonorPhotoWriter,
) {
  const req = yield* HttpServerRequest.HttpServerRequest;
  const path = url.pathname;
  const operator = yield* resolveOperatorFromRequest(req.headers.cookie, account);

  // GET /api/yard-os/workspace
  if (req.method === "GET" && path === "/api/yard-os/workspace") {
    const workspace = yield* readYardOsWorkspace(operator, url.searchParams.get("yard"));

    return yield* jsonResponse(workspace);
  }

  // GET /api/yard-os/invites/:token
  const invitePreviewMatch = /^\/api\/yard-os\/invites\/([^/]+)$/u.exec(path);

  if (req.method === "GET" && invitePreviewMatch?.[1]) {
    const preview = yield* previewYardInvite(decodeURIComponent(invitePreviewMatch[1]), operator);

    return yield* jsonResponse(preview);
  }

  // All remaining routes require an authenticated session
  if (!operator) {
    return yield* errorJson("Sign in required to access Yard OS.", 401);
  }

  // POST /api/yard-os/invites/:token/accept
  const inviteAcceptMatch = /^\/api\/yard-os\/invites\/([^/]+)\/accept$/u.exec(path);

  if (req.method === "POST" && inviteAcceptMatch?.[1]) {
    return yield* acceptYardInvite(decodeURIComponent(inviteAcceptMatch[1]), operator).pipe(
      Effect.flatMap((result) => jsonResponse(result)),
      Effect.catchTag("YardOsAccessError", handleKnownError),
    );
  }

  // POST /api/yard-os/yards (admin bootstrap)
  if (req.method === "POST" && path === "/api/yard-os/yards") {
    const body = yield* parseJsonBody(CreateYardProfileInput);

    if (Option.isNone(body)) return yield* errorJson("Invalid yard profile payload.", 400);

    return yield* createYardProfile(operator, body.value).pipe(
      Effect.flatMap((created) => jsonResponse(created, 201)),
      Effect.catchTag("YardOsAccessError", handleKnownError),
    );
  }

  // POST /api/yard-os/invites
  if (req.method === "POST" && path === "/api/yard-os/invites") {
    const body = yield* parseJsonBody(CreateYardInviteInput);

    if (Option.isNone(body)) return yield* errorJson("Invalid invite payload.", 400);

    return yield* createYardInvite(operator, body.value).pipe(
      Effect.flatMap((created) => jsonResponse(created, 201)),
      Effect.catchTag("YardOsAccessError", handleKnownError),
    );
  }

  // POST /api/yard-os/members/revoke
  if (req.method === "POST" && path === "/api/yard-os/members/revoke") {
    const body = yield* parseJsonBody(RevokeYardMemberInput);

    if (Option.isNone(body)) return yield* errorJson("Invalid revoke member payload.", 400);

    return yield* revokeYardMember(operator, body.value).pipe(
      Effect.flatMap(() => jsonResponse({ ok: true })),
      Effect.catchTag("YardOsAccessError", handleKnownError),
    );
  }

  // POST /api/yard-os/invites/revoke
  if (req.method === "POST" && path === "/api/yard-os/invites/revoke") {
    const body = yield* parseJsonBody(RevokeYardInviteInput);

    if (Option.isNone(body)) return yield* errorJson("Invalid revoke invite payload.", 400);

    return yield* revokeYardInvite(operator, body.value).pipe(
      Effect.flatMap(() => jsonResponse({ ok: true })),
      Effect.catchTag("YardOsAccessError", handleKnownError),
    );
  }

  // POST /api/yard-os/photos?yardId=...
  if (req.method === "POST" && path === "/api/yard-os/photos") {
    const yardId = url.searchParams.get("yardId")?.trim() ?? "";

    if (!yardId) return yield* errorJson("Missing yardId query parameter.", 400);

    const buffer = yield* req.arrayBuffer.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(4_000_000)),
      Effect.option,
    );

    if (Option.isNone(buffer))
      return yield* errorJson("Photo upload must be 4 MB or smaller.", 400);

    return yield* uploadYardOsPhoto(
      operator,
      yardId,
      new Uint8Array(buffer.value),
      photoBucket,
    ).pipe(
      Effect.flatMap((uploaded) => jsonResponse(uploaded, 201)),
      Effect.catchTag("YardOsAccessError", handleKnownError),
    );
  }

  // POST /api/yard-os/vehicles/publish
  if (req.method === "POST" && path === "/api/yard-os/vehicles/publish") {
    const body = yield* parseJsonBody(PublishVehicleInput);

    if (Option.isNone(body)) return yield* errorJson("Invalid vehicle publish payload.", 400);

    return yield* requireYardAccess(operator, body.value.yardId, [
      "owner",
      "manager",
      "intake",
    ]).pipe(
      Effect.flatMap(() => publishYardOsVehicle(operator.userId, body.value)),
      Effect.flatMap((result) => jsonResponse(result, result.idempotent ? 200 : 201)),
      Effect.catchTag("YardOsAccessError", handleKnownError),
      Effect.catchTag("YardOsPublishError", handleKnownError),
    );
  }

  // POST /api/yard-os/vehicles/move
  if (req.method === "POST" && path === "/api/yard-os/vehicles/move") {
    const body = yield* parseJsonBody(MoveVehicleRowInput);

    if (Option.isNone(body)) return yield* errorJson("Invalid move row payload.", 400);

    return yield* requireYardAccess(operator, body.value.yardId, [
      "owner",
      "manager",
      "intake",
    ]).pipe(
      Effect.flatMap(() => moveYardOsVehicleRow(operator.userId, body.value)),
      Effect.flatMap((vehicle) => jsonResponse({ vehicle })),
      Effect.catchTag("YardOsAccessError", handleKnownError),
      Effect.catchTag("YardOsPublishError", handleKnownError),
    );
  }

  // POST /api/yard-os/vehicles/crush
  if (req.method === "POST" && path === "/api/yard-os/vehicles/crush") {
    const body = yield* parseJsonBody(CrushVehicleInput);

    if (Option.isNone(body)) return yield* errorJson("Invalid crush vehicle payload.", 400);

    return yield* requireYardAccess(operator, body.value.yardId, [
      "owner",
      "manager",
      "intake",
    ]).pipe(
      Effect.flatMap(() => crushYardOsVehicle(operator.userId, body.value)),
      Effect.flatMap((vehicle) => jsonResponse({ vehicle })),
      Effect.catchTag("YardOsAccessError", handleKnownError),
      Effect.catchTag("YardOsPublishError", handleKnownError),
    );
  }

  // POST /api/yard-os/vehicles/restore
  if (req.method === "POST" && path === "/api/yard-os/vehicles/restore") {
    const body = yield* parseJsonBody(RestoreVehicleInput);

    if (Option.isNone(body)) return yield* errorJson("Invalid restore vehicle payload.", 400);

    return yield* requireYardAccess(operator, body.value.yardId, [
      "owner",
      "manager",
      "intake",
    ]).pipe(
      Effect.flatMap(() => restoreYardOsVehicle(operator.userId, body.value)),
      Effect.flatMap((vehicle) => jsonResponse({ vehicle })),
      Effect.catchTag("YardOsAccessError", handleKnownError),
      Effect.catchTag("YardOsPublishError", handleKnownError),
    );
  }

  return HttpServerResponse.empty({ status: 404, headers: NO_INDEX_HEADERS });
});
