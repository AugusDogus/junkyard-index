import { createHash } from "node:crypto";
import {
  isPullapartRequest,
  type PullapartRequest,
} from "@junkyard-index/crawlers/pullapart-request";
import { RuntimeContext } from "alchemy";
import type { R2 } from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import { maxBytes, observation, permittedStatus, type Received } from "./transport.ts";

export class PullapartDocumentError extends Schema.TaggedError<PullapartDocumentError>()(
  "PullapartDocumentError",
  { message: Schema.String },
) {}

export const failure = (message: string) => new PullapartDocumentError({ message });

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const attempt = Schema.String.check(Schema.isUUID(4));
const intent = Schema.Struct({ id: attempt, requestHash: digest });

const receipt = Schema.Struct({
  id: attempt,
  request: Schema.Unknown,
  requestHash: digest,
  bodyHash: digest,
  observation,
});

export const requestHash = (day: string, request: PullapartRequest) =>
  hash(
    JSON.stringify([
      "pullapart/v1",
      day,
      request.kind,
      request.yard,
      request.method,
      request.url,
      "body" in request ? request.body : null,
    ]),
  );

export type Stored = Received & { request: PullapartRequest; seal: string };

export const decodeReceipt = Effect.fnUntraced(function* (
  id: string,
  day: string,
  expected: PullapartRequest,
  metadata: string,
  bytes: Uint8Array,
  size: number,
) {
  const value = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(receipt))(metadata);

  const body = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => failure("Archived Pull-A-Part body is invalid UTF-8."),
  });

  const { outcome, rejection } = value.observation;

  if (
    value.id !== id ||
    value.requestHash !== requestHash(day, expected) ||
    !isPullapartRequest(value.request) ||
    requestHash(day, value.request) !== value.requestHash ||
    bytes.byteLength !== size ||
    hash(body) !== value.bodyHash ||
    (rejection === null &&
      (outcome.kind !== "response" ||
        outcome.challenge ||
        !permittedStatus(value.request, outcome.status) ||
        (outcome.status === 200 && !body)))
  )
    return yield* failure(
      "Archived Pull-A-Part request, response or observation differs from its receipt.",
    );

  return {
    request: value.request,
    body,
    observation: value.observation,
    seal: hash(metadata),
  } satisfies Stored;
});

type BucketRead<A> = Effect.Effect<A, R2.R2Error, RuntimeContext>;

export type ReceiptBucket = {
  get: (
    key: string,
  ) => BucketRead<Pick<R2.ObjectBody, "size" | "customMetadata" | "text" | "bytes"> | null>;
  put: (
    key: string,
    value: string,
    options: {
      onlyIf: { etagDoesNotMatch: "*" };
      customMetadata?: { receipt: string };
    },
  ) => BucketRead<{ key: string } | null>;
};

export function receiptStore(bucket: ReceiptBucket, day: string, request: PullapartRequest) {
  const identity = requestHash(day, request);
  const prefix = `live/pullapart/${day}/${identity}`;

  const readIntent = (create: boolean) =>
    Effect.gen(function* () {
      const key = prefix + "/intent";

      if (create) {
        const id = crypto.randomUUID();

        if (
          yield* bucket.put(key, JSON.stringify({ id, requestHash: identity }), {
            onlyIf: { etagDoesNotMatch: "*" },
          })
        )
          return id;
      }

      const object = yield* bucket.get(key);

      if (!object || object.size > 512)
        return yield* failure("Missing or invalid Pull-A-Part request intent.");

      const held = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(intent))(
        yield* object.text(),
      );

      if (held.requestHash !== identity)
        return yield* failure("Pull-A-Part intent belongs to another request.");

      return held.id;
    });

  const prior = (id: string) =>
    Effect.gen(function* () {
      const object = yield* bucket.get(prefix + "/response");

      if (!object) return null;

      if (object.size > maxBytes)
        return yield* failure("Archived Pull-A-Part body exceeds the capture limit.");
      const metadata = object.customMetadata?.receipt;

      if (!metadata) return yield* failure("Archive is missing Pull-A-Part response metadata.");

      return yield* decodeReceipt(id, day, request, metadata, yield* object.bytes(), object.size);
    });

  const save = (id: string, received: Received) =>
    Effect.gen(function* () {
      const metadata = JSON.stringify({
        id,
        request,
        requestHash: identity,
        bodyHash: hash(received.body),
        observation: received.observation,
      });

      const created = yield* bucket.put(prefix + "/response", received.body, {
        onlyIf: { etagDoesNotMatch: "*" },
        customMetadata: { receipt: metadata },
      });

      if (!created)
        return yield* failure("Conflicting Pull-A-Part receipt. Reconcile the retained attempt.");

      return { ...received, request, seal: hash(metadata) } satisfies Stored;
    });

  // A response captured before an interrupted PostgreSQL completion may be resumed by its
  // original live attempt. Archive-only readers require independent proof that completion returned.
  const close = (seal: string, create: boolean) =>
    Effect.gen(function* () {
      const key = prefix + "/closed";

      if (create && (yield* bucket.put(key, seal, { onlyIf: { etagDoesNotMatch: "*" } }))) return;
      const object = yield* bucket.get(key);

      if (!object || object.size !== 64 || (yield* object.text()) !== seal)
        return yield* failure("Pull-A-Part receipt lacks a matching closed shared-budget attempt.");
    });

  const storage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(RuntimeContext.phantom),
      Effect.mapError((error) =>
        error instanceof PullapartDocumentError
          ? error
          : failure(
              "Unable to verify immutable Pull-A-Part evidence in R2. Inspect the retained attempt before retrying.",
            ),
      ),
    );

  return {
    intent: (create: boolean) => storage(readIntent(create)),
    prior: (id: string) => storage(prior(id)),
    save: (id: string, received: Received) => storage(save(id, received)),
    close: (seal: string, create: boolean) => storage(close(seal, create)).pipe(Effect.asVoid),
  };
}
