import {
  pullapartRequest,
  type PullapartRequest,
} from "@junkyard-index/crawlers/pullapart-request";
import { Effect, Schema, flow } from "effect";
import { HttpServerResponse } from "effect/http";
import { sha256 } from "../native-archive/body.ts";
import { failure, requestHash } from "../pullapart/receipt.ts";
import type { JointBinding } from "./authority-contract.ts";

const positive = Schema.Int.check(Schema.isGreaterThan(0));
const vehicle = { locationId: positive, ticketId: positive, lineId: positive };

const locator = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("locations") }),
  Schema.Struct({
    kind: Schema.Literal("geo"),
    zip: Schema.String.check(Schema.isPattern(/^\d{5}$/)),
  }),
  Schema.Struct({ kind: Schema.Literal("makes"), locationId: positive }),
  Schema.Struct({ kind: Schema.Literal("search"), locationId: positive, makeId: positive }),
  Schema.Struct({ kind: Schema.Literal("detail"), ...vehicle }),
  Schema.Struct({ kind: Schema.Literal("image"), ...vehicle }),
]);

type Locator = typeof locator.Type;

const zero = Schema.Literal(0);

const checkpoint = Schema.Union([
  Schema.Struct({ locationId: zero, makeId: zero }),
  Schema.Struct({ locationId: positive, makeId: positive }),
]);

const envelope = Schema.Struct({
  source: Schema.Literal("pullapart"),
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  workerRunId: Schema.String.check(Schema.isUUID(4), Schema.isPattern(/^[0-9a-f-]+$/)),
  ordinaryRunId: Schema.String.check(Schema.isUUID(4), Schema.isPattern(/^[0-9a-f-]+$/)),
  workflowRunId: Schema.String.check(Schema.isPattern(/^wrun_[A-Za-z0-9_-]{1,120}$/)),
  checkpoint,
  locator,
  requestHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

function nativeRequest(key: Locator) {
  switch (key.kind) {
    case "locations":
      return pullapartRequest.locations();
    case "geo":
      return pullapartRequest.geo(key.zip);
    case "makes":
      return pullapartRequest.makes(key.locationId);
    case "search":
      return pullapartRequest.search(key.locationId, key.makeId);
    case "detail":
    case "image":
      return pullapartRequest[key.kind]({
        locID: key.locationId,
        ticketID: key.ticketId,
        lineID: key.lineId,
      });
  }
}

function locatorKey(request: PullapartRequest) {
  switch (request.kind) {
    case "locations":
      return [request.kind];
    case "geo":
      return [request.kind, request.zip];
    case "makes":
      return [request.kind, request.locationId];
    case "search":
      return [request.kind, request.locationId, request.makeId];
    case "detail":
    case "image":
      return [request.kind, request.locationId, request.ticketId, request.lineId];
  }
}

export function jointBinding(day: string, request: PullapartRequest): JointBinding {
  return {
    source: "pullapart",
    day,
    locatorSha256: sha256(JSON.stringify(["pullapart-locator/v1", ...locatorKey(request)])),
    logicalKeySha256: requestHash(day, request),
    method: request.method,
    url: request.url,
    localYards: request.yard === null ? [] : [request.yard],
    requestBodySha256: sha256(request.body ?? ""),
    allowNotFound: request.kind === "detail" || request.kind === "image",
  };
}

export const decodeOrdinaryDemand = flow(
  Schema.decodeUnknownEffect(envelope, { onExcessProperty: "error" }),
  Effect.flatMap(
    Effect.fnUntraced(function* (demand: typeof envelope.Type) {
      const request = nativeRequest(demand.locator);
      const midnight = Date.parse(demand.day + "T00:00:00Z");

      if (
        !Number.isFinite(midnight) ||
        new Date(midnight).toISOString().slice(0, 10) !== demand.day ||
        demand.requestHash !== requestHash(demand.day, request)
      )
        return yield* failure(
          "Pull-A-Part ordinary demand has an invalid UTC day or a mismatched canonical request digest.",
        );

      return { ...demand, request };
    }),
  ),
);

export type OrdinaryDemand = Effect.Success<ReturnType<typeof decodeOrdinaryDemand>>;

export type JointReply =
  | { kind: "waiting" | "fenced" }
  | {
      kind: "document";
      attemptId: string;
      workerRunId: string;
      status: 200 | 404;
      observedAt: string;
      bytes: Uint8Array;
      sha256: string;
    };

export function jointRelayResponse(demand: OrdinaryDemand, result: JointReply) {
  const headers = { "cache-control": "private, no-store, no-transform" };

  if (result.kind !== "document")
    return result.kind === "waiting"
      ? HttpServerResponse.empty({ status: 202, headers: { ...headers, "retry-after": "2" } })
      : HttpServerResponse.empty({ status: 409, headers });

  return HttpServerResponse.uint8Array(result.bytes, {
    status: 200,
    headers: {
      ...headers,
      "content-type": "application/json",
      "content-length": String(result.bytes.byteLength),
      "x-joint-day": demand.day,
      "x-joint-source": demand.source,
      "x-joint-ordinary-run": demand.ordinaryRunId,
      "x-joint-workflow-run": demand.workflowRunId,
      "x-joint-worker-run": result.workerRunId,
      "x-joint-attempt": result.attemptId,
      "x-joint-native-status": String(result.status),
      "x-joint-observed-at": result.observedAt,
      "x-joint-sha256": result.sha256,
      "x-joint-request-sha256": demand.requestHash,
      "x-joint-target-sha256": sha256(demand.request.url),
    },
  });
}
