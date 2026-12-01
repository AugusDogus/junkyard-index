import { sign, verify, type KeyObject } from "node:crypto";
import { Effect, Schema } from "effect";
import {
  LedgerProjection,
  TrafficProjection,
  ObservationDay,
} from "./bristol-projection-contract.ts";
import { CaptureFailed } from "./private-capture.ts";

const strict = { onExcessProperty: "error" } as const;
const role = Schema.Literals(["bristol-ledger-v1", "bristol-traffic-v1"]);

const Envelope = Schema.Struct({
  body: Schema.String,
  signature: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{86}$/u)),
});

const bound = 3 * 1024 * 1024;

const signedBytes = (kind: typeof role.Type, day: typeof ObservationDay.Type, body: string) =>
  Buffer.from(JSON.stringify(["junkyard-index/bristol-observation/v1", kind, day, body]));

const fail = (message: string) => new CaptureFailed({ message });

export function signBristolProjection(
  projection: typeof LedgerProjection.Type | typeof TrafficProjection.Type,
  key: KeyObject,
) {
  return Effect.gen(function* () {
    if (key.type !== "private" || key.asymmetricKeyType !== "ed25519")
      return yield* fail("A source-specific private Ed25519 signing key is required.");
    const schema = projection.kind === "bristol-ledger-v1" ? LedgerProjection : TrafficProjection;
    const clean = yield* Schema.decodeUnknownEffect(schema)(projection, strict);
    const body = JSON.stringify(clean);

    if (Buffer.byteLength(body) > bound)
      return yield* fail("The Bristol observation exceeds the signed receipt size limit.");

    return JSON.stringify({
      body,
      signature: sign(null, signedBytes(clean.kind, clean.day, body), key).toString("base64url"),
    });
  });
}

export function verifyBristolEnvelope(
  wire: string,
  kind: typeof role.Type,
  day: typeof ObservationDay.Type,
  key: KeyObject,
) {
  return Effect.gen(function* () {
    if (
      key.type !== "public" ||
      key.asymmetricKeyType !== "ed25519" ||
      Buffer.byteLength(wire) > 2 * bound
    )
      return yield* fail("The source verification key or receipt size is invalid.");
    const entry = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Envelope))(wire, strict);
    const bytes = Buffer.from(entry.signature, "base64url");

    if (
      Buffer.byteLength(entry.body) > bound ||
      bytes.toString("base64url") !== entry.signature ||
      !verify(null, signedBytes(kind, day, entry.body), key, bytes)
    )
      return yield* fail("The receipt did not verify for its pinned source and observation day.");

    return entry.body;
  });
}
