import { createHash } from "node:crypto";
import { Effect, Redacted, Schema } from "effect";
import { PolarConflict } from "../src/subscriptions/polar-event.ts";
import { verifyPolarDelivery } from "../src/subscriptions/polar-shadow.ts";

const wire = Schema.Struct({
  headers: Schema.Struct({
    "webhook-id": Schema.NonEmptyString,
    "webhook-timestamp": Schema.NonEmptyString,
    "webhook-signature": Schema.NonEmptyString,
  }),
  bodyBase64: Schema.NonEmptyString,
});

export const readPrivateText = (path: string) =>
  Effect.tryPromise({
    try: async () => {
      const file = Bun.file(path);

      if (file.size > 2 * 1024 * 1024) throw new RangeError();

      return file.text();
    },
    catch: () => new PolarConflict({ message: "Private file is unreadable or exceeds two MiB." }),
  });

export const readSignedPolarEnvelope = Effect.fnUntraced(function* (
  file: string,
  secret: Redacted.Redacted<string>,
) {
  const text = yield* readPrivateText(file);

  const receipt = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(wire))(text).pipe(
    Effect.mapError(
      () => new PolarConflict({ message: "Expected signed Polar headers and a base64 raw body." }),
    ),
  );

  const bytes = Buffer.from(receipt.bodyBase64, "base64");

  if (bytes.length > 1024 * 1024 || bytes.toString("base64") !== receipt.bodyBase64)
    return yield* new PolarConflict({ message: "Invalid or oversized Polar delivery body." });

  const event = yield* verifyPolarDelivery(Uint8Array.from(bytes).buffer, receipt.headers, secret);

  return {
    deliveryId: receipt.headers["webhook-id"],
    digest: createHash("sha256").update(bytes).digest("hex"),
    event,
  };
});
