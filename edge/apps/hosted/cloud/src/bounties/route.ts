import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { BountyCommand } from "@junkyard-index/hosted-cloud-web/bounties";
import { ByteSize, Effect, Option, Result, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { sessionCookie } from "../account/guest-route.ts";
import { fieldMessage } from "../forms/input.ts";
import type { ViewerService } from "../infrastructure/account-worker.ts";
import type { InventoryReader } from "../infrastructure/api-worker.ts";
import { serializeRequestInit } from "../infrastructure/rpc-http.ts";
import { photoPrefix, photoSize } from "../photos/donor-photo.ts";
import { storeDonorPhotoPath } from "../photos/donor-photo-write.ts";
import type { BountyListFilter } from "./store.ts";

const headers = { "cache-control": "private, no-store" };

const StatusFilter = Schema.Literals(["open", "in_progress", "completed", "all"]);
const Uuid = Schema.String.check(Schema.isUUID(4));

function linkedBounty(params: URLSearchParams) {
  const id = params.get("bounty");

  return Schema.is(Uuid)(id) ? id : undefined;
}

function parseFilter(params: URLSearchParams): BountyListFilter {
  const rawStatus = params.get("status");
  const status = Schema.is(StatusFilter)(rawStatus) ? rawStatus : "open";
  const lat = Number(params.get("lat"));
  const lng = Number(params.get("lng"));
  const radius = Number(params.get("radius"));

  const hasGeo =
    params.has("lat") &&
    params.has("lng") &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180;

  return {
    status,
    state: params.get("state")?.trim() || undefined,
    make: params.get("make")?.trim() || undefined,
    q: params.get("q")?.trim() || undefined,
    lat: hasGeo ? lat : undefined,
    lng: hasGeo ? lng : undefined,
    radiusMiles:
      hasGeo && Number.isFinite(radius) && radius > 0 && radius <= 1000 ? radius : undefined,
    mine: params.get("mine") === "1",
    bounty: linkedBounty(params),
  };
}

/**
 * Builds the SSR preload filter for `/bounties` page loads while ignoring
 * dialog-prefill query parameters (`state` for `action=become-puller`, `make`
 * for `action=post` or `new=1`) so prefilled deep links do not hide open
 * bounties behind an unfiltered board toolbar.
 */
export function parseBountiesPreloadFilter(params: URLSearchParams): BountyListFilter {
  const rawStatus = params.get("status");
  const status = Schema.is(StatusFilter)(rawStatus) ? rawStatus : "open";
  const action = params.get("action");
  const isPullerPrefill = action === "become-puller";
  const isPostPrefill = action === "post" || params.get("new") === "1";

  return {
    status,
    state: isPullerPrefill ? undefined : params.get("state")?.trim() || undefined,
    make: isPostPrefill ? undefined : params.get("make")?.trim() || undefined,
    q: params.get("q")?.trim() || undefined,
    mine: params.get("mine") === "1",
    bounty: linkedBounty(params),
  };
}

function detectImageType(bytes: Uint8Array): "image/jpeg" | "image/png" | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";

  if (
    bytes.byteLength >= 8 &&
    Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from("89504e470d0a1a0a", "hex"))
  )
    return "image/png";

  return null;
}

export type BountyAccount = Pick<
  ViewerService,
  | "readBountyBoard"
  | "writeBountyBoard"
  | "canUploadBountyProof"
  | "readBountyHandoff"
  | "startPullerConnectOnboarding"
  | "syncPullerConnectStatus"
  | "startBountyEscrowCheckout"
  | "releaseBountyPayout"
  | "bountyStripeWebhook"
>;

export const bountyApiResponse = Effect.fnUntraced(function* (
  account: Pick<BountyAccount, "readBountyBoard" | "writeBountyBoard">,
  interactiveWrites: boolean,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.originalUrl);
  const cookie = sessionCookie(request.headers.cookie) ?? "";

  if (request.method === "GET") {
    const result = yield* account.readBountyBoard(cookie, parseFilter(url.searchParams));

    return result.ok
      ? yield* HttpServerResponse.json(result.state, { headers })
      : yield* HttpServerResponse.json(
          { error: result.message },
          { status: result.status, headers },
        );
  }

  if (request.method !== "POST")
    return HttpServerResponse.empty({ status: 405, headers: { ...headers, allow: "GET, POST" } });

  if (!interactiveWrites) return HttpServerResponse.empty({ status: 503, headers });

  if (request.headers.origin && request.headers.origin !== url.origin)
    return HttpServerResponse.empty({ status: 403, headers });

  if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return HttpServerResponse.empty({ status: 415, headers });

  const body = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(32)),
    Effect.option,
  );

  if (Option.isNone(body))
    return yield* HttpServerResponse.json(
      { error: "Invalid JSON payload" },
      { status: 400, headers },
    );

  const decoded = Schema.decodeUnknownResult(BountyCommand, { onExcessProperty: "error" })(
    body.value,
  );

  if (Result.isFailure(decoded))
    return yield* HttpServerResponse.json(
      { error: fieldMessage(decoded.failure) },
      { status: 400, headers },
    );

  const result = yield* account.writeBountyBoard(cookie, decoded.success);

  return result.ok
    ? yield* HttpServerResponse.json(
        { id: result.id, status: result.status, refund: result.refund },
        { headers },
      )
    : yield* HttpServerResponse.json({ error: result.message }, { status: result.status, headers });
});

export const bountyProofUploadResponse = Effect.fnUntraced(function* (
  account: BountyAccount,
  api: InventoryReader,
  interactiveWrites: boolean,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.originalUrl);

  if (request.method !== "POST")
    return HttpServerResponse.empty({ status: 405, headers: { ...headers, allow: "POST" } });

  if (!interactiveWrites) return HttpServerResponse.empty({ status: 503, headers });

  if (request.headers.origin && request.headers.origin !== url.origin)
    return HttpServerResponse.empty({ status: 403, headers });

  const bountyId = url.searchParams.get("bountyId");

  if (!Schema.is(Uuid)(bountyId))
    return yield* HttpServerResponse.json(
      { error: "Valid bountyId query parameter is required." },
      { status: 400, headers },
    );

  const cookie = sessionCookie(request.headers.cookie) ?? "";
  const allowed = cookie ? yield* account.canUploadBountyProof(cookie, bountyId) : false;

  if (!allowed)
    return yield* HttpServerResponse.json(
      {
        error:
          "Only the accepted puller can upload a proof-of-pull photo, once the buyer has paid.",
      },
      { status: 403, headers },
    );

  const body = yield* request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(4_000_000)),
    Effect.option,
  );

  if (Option.isNone(body))
    return yield* HttpServerResponse.json(
      { error: "Photo must be a JPEG or PNG under 4 MB." },
      { status: 400, headers },
    );

  const bytes = new Uint8Array(body.value);

  if (!Schema.is(photoSize)(bytes.byteLength) || !detectImageType(bytes))
    return yield* HttpServerResponse.json(
      { error: "Upload a valid JPEG or PNG image under 4 MB." },
      { status: 400, headers },
    );

  const hash = createHash("sha256").update(bytes).digest("hex");

  const stored = yield* api.readInventoryBuffered(
    serializeRequestInit(new URL(storeDonorPhotoPath + hash, url.origin), {
      method: "PUT",
      body: bytes,
    }),
  );

  if (stored.status !== 204)
    return yield* HttpServerResponse.json(
      { error: "Could not store proof photo right now. Please retry." },
      { status: 503, headers },
    );

  return yield* HttpServerResponse.json({ url: photoPrefix + hash }, { headers });
});

const BountyIdBody = Schema.Struct({
  bountyId: Uuid,
});

export const bountyConnectOnboardResponse = Effect.fnUntraced(function* (
  account: BountyAccount,
  interactiveWrites: boolean,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.originalUrl);

  if (request.method !== "POST")
    return HttpServerResponse.empty({ status: 405, headers: { ...headers, allow: "POST" } });

  if (!interactiveWrites) return HttpServerResponse.empty({ status: 503, headers });

  if (request.headers.origin && request.headers.origin !== url.origin)
    return HttpServerResponse.empty({ status: 403, headers });

  const cookie = sessionCookie(request.headers.cookie) ?? "";
  const result = yield* account.startPullerConnectOnboarding(cookie, url.origin);

  if (!result.ok) {
    return yield* HttpServerResponse.json(
      { error: result.message },
      { status: result.status, headers },
    );
  }

  if ("unavailable" in result) {
    return yield* HttpServerResponse.json(
      { unavailable: true, message: result.message },
      { status: 200, headers },
    );
  }

  return yield* HttpServerResponse.json({ url: result.url }, { headers });
});

export const bountyConnectSyncResponse = Effect.fnUntraced(function* (
  account: BountyAccount,
  interactiveWrites: boolean,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.originalUrl);

  if (request.method !== "POST")
    return HttpServerResponse.empty({ status: 405, headers: { ...headers, allow: "POST" } });

  if (!interactiveWrites) return HttpServerResponse.empty({ status: 503, headers });

  if (request.headers.origin && request.headers.origin !== url.origin)
    return HttpServerResponse.empty({ status: 403, headers });

  const cookie = sessionCookie(request.headers.cookie) ?? "";
  const result = yield* account.syncPullerConnectStatus(cookie);

  return result.ok
    ? yield* HttpServerResponse.json({ payoutStatus: result.payoutStatus }, { headers })
    : yield* HttpServerResponse.json({ error: result.message }, { status: result.status, headers });
});

export const bountyEscrowCheckoutResponse = Effect.fnUntraced(function* (
  account: BountyAccount,
  interactiveWrites: boolean,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.originalUrl);

  if (request.method !== "POST")
    return HttpServerResponse.empty({ status: 405, headers: { ...headers, allow: "POST" } });

  if (!interactiveWrites) return HttpServerResponse.empty({ status: 503, headers });

  if (request.headers.origin && request.headers.origin !== url.origin)
    return HttpServerResponse.empty({ status: 403, headers });

  const body = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(8)),
    Effect.option,
  );

  const parsed = Option.flatMap(body, Schema.decodeUnknownOption(BountyIdBody));

  if (Option.isNone(parsed))
    return yield* HttpServerResponse.json(
      { error: "Valid bountyId is required." },
      { status: 400, headers },
    );

  const cookie = sessionCookie(request.headers.cookie) ?? "";

  const result = yield* account.startBountyEscrowCheckout(
    cookie,
    parsed.value.bountyId,
    url.origin,
  );

  return result.ok
    ? yield* HttpServerResponse.json({ url: result.url }, { headers })
    : yield* HttpServerResponse.json({ error: result.message }, { status: result.status, headers });
});

/** Never cached: who may see the details changes with the payment. */
export const bountyHandoffResponse = Effect.fnUntraced(function* (
  account: Pick<BountyAccount, "readBountyHandoff">,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;

  if (request.method !== "GET")
    return HttpServerResponse.empty({ status: 405, headers: { ...headers, allow: "GET" } });

  const bountyId = new URL(request.originalUrl).searchParams.get("bounty");

  if (!Schema.is(Uuid)(bountyId))
    return yield* HttpServerResponse.json(
      { error: "Valid bounty query parameter is required." },
      { status: 400, headers },
    );

  const cookie = sessionCookie(request.headers.cookie) ?? "";
  const result = yield* account.readBountyHandoff(cookie, bountyId);

  return result.ok
    ? yield* HttpServerResponse.json(result.handoff, { headers })
    : yield* HttpServerResponse.json({ error: result.message }, { status: result.status, headers });
});

export const bountyEscrowReleaseResponse = Effect.fnUntraced(function* (
  account: BountyAccount,
  interactiveWrites: boolean,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.originalUrl);

  if (request.method !== "POST")
    return HttpServerResponse.empty({ status: 405, headers: { ...headers, allow: "POST" } });

  if (!interactiveWrites) return HttpServerResponse.empty({ status: 503, headers });

  if (request.headers.origin && request.headers.origin !== url.origin)
    return HttpServerResponse.empty({ status: 403, headers });

  const body = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(8)),
    Effect.option,
  );

  const parsed = Option.flatMap(body, Schema.decodeUnknownOption(BountyIdBody));

  if (Option.isNone(parsed))
    return yield* HttpServerResponse.json(
      { error: "Valid bountyId is required." },
      { status: 400, headers },
    );

  const cookie = sessionCookie(request.headers.cookie) ?? "";
  const result = yield* account.releaseBountyPayout(cookie, parsed.value.bountyId);

  return result.ok
    ? yield* HttpServerResponse.json({ transferId: result.transferId }, { headers })
    : yield* HttpServerResponse.json({ error: result.message }, { status: result.status, headers });
});

export const bountyStripeWebhookResponse = Effect.fnUntraced(function* (
  account: BountyAccount,
  interactiveWrites: boolean,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;

  if (request.method !== "POST")
    return HttpServerResponse.empty({ status: 405, headers: { ...headers, allow: "POST" } });

  if (!interactiveWrites) return HttpServerResponse.empty({ status: 503, headers });

  const signature = request.headers["stripe-signature"];

  if (!signature) return HttpServerResponse.empty({ status: 400, headers });

  const body = yield* request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.mebibytes(1)),
    Effect.option,
  );

  if (Option.isNone(body)) return HttpServerResponse.empty({ status: 400, headers });

  const status = yield* account.bountyStripeWebhook(body.value, signature);

  return HttpServerResponse.empty({ status, headers });
});
