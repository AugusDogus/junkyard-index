import { Option, Schema } from "effect";
import type { HttpServerRequest } from "effect/http";
import { sha256 } from "./body.ts";

export const NativeSource = Schema.Literals([
  "row52",
  "pullapart",
  "autorecycler",
  "chesterfield",
  "hollanderstores",
  "urgiis",
  "pickapartva",
  "army",
  "partsgalore",
]);

export const uuid = Schema.String.check(Schema.isUUID(4), Schema.isPattern(/^[a-f0-9-]+$/));
export const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const yard = Schema.NonEmptyString.check(Schema.isMaxLength(128));

const identity = {
  stack: Schema.Literals(["vercel", "cloudflare"]),
  source: NativeSource,
  day,
  runId: uuid,
  logicalKeySha256: digest,
  attemptId: uuid,
  method: Schema.Literals(["GET", "POST"]),

  requestBodySha256: digest,
  localYards: Schema.Array(yard).check(Schema.isMaxLength(256)),
} as const;

export const NativeIdentity = Schema.Struct({ ...identity, targetSha256: digest });

export type NativeIdentity = typeof NativeIdentity.Type;

export const NativeAttempt = Schema.Struct({
  ...identity,
  url: Schema.String.check(Schema.isMaxLength(8192)),
});

export type NativeAttempt = typeof NativeAttempt.Type;

export const nativePath = Schema.Union([
  Schema.Tuple([
    Schema.Literal(""),
    Schema.Literal("v1"),
    Schema.Literal("vercel"),
    NativeSource,
    Schema.Literal("attempt"),
    uuid,
    Schema.Literals(["document", "observed"]),
  ]),
  Schema.Tuple([
    Schema.Literal(""),
    Schema.Literal("v1"),
    Schema.Literal("vercel"),
    Schema.Literal("hollanderstores"),
    Schema.Literal("attempt"),
    uuid,
    Schema.Literal("large-card"),
  ]),
]);

const emptyDigest = sha256("");

const media = Schema.String.check(
  Schema.isPattern(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/),
  Schema.isMaxLength(128),
);

export const NativeResponse = Schema.Struct({
  sha256: digest,
  status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  contentType: media,
});

export type NativeResponse = typeof NativeResponse.Type;

export function validAttempt(input: NativeAttempt) {
  const { day, url, method, requestBodySha256, localYards } = input;
  const time = Date.parse(day + "T00:00:00Z");
  const target = URL.parse(url);

  return (
    Schema.is(NativeAttempt)(input) &&
    Number.isFinite(time) &&
    new Date(time).toISOString().slice(0, 10) === day &&
    target?.protocol === "https:" &&
    target.href === url &&
    !target.username &&
    !target.password &&
    !target.hash &&
    (method !== "GET" || requestBodySha256 === emptyDigest) &&
    localYards.every((id, index) => index === 0 || id > (localYards[index - 1] ?? ""))
  );
}

export function provenance(a: NativeAttempt) {
  const { url, ...identity } = a;

  return { ...identity, targetSha256: sha256(url) };
}

export function nativeUpload(
  request: HttpServerRequest.HttpServerRequest,
  source: typeof NativeSource.Type,
  attemptId: string,
) {
  const h = request.headers;
  const yards = h["x-native-yards"];

  const claim = Schema.decodeUnknownOption(NativeAttempt)({
    attemptId,
    stack: "vercel",
    source,
    day: h["x-native-day"],
    runId: h["x-native-run"],
    logicalKeySha256: h["x-native-logical-sha256"],
    method: h["x-native-method"],
    url: h["x-native-target"],
    requestBodySha256: h["x-native-request-sha256"],
    localYards: yards === undefined ? undefined : yards === "" ? [] : yards.split(","),
  });

  const code = h["x-native-status"];

  const response = Schema.decodeUnknownOption(NativeResponse)({
    sha256: h["x-native-sha256"],
    status: /^\d{3}$/.test(code ?? "") ? Number(code) : null,
    contentType: h["content-type"]?.split(";", 1)[0]?.trim().toLowerCase(),
  });

  if (
    h["content-range"] !== undefined ||
    h["cf-mitigated"] === "challenge" ||
    Option.isNone(claim) ||
    Option.isNone(response) ||
    !validAttempt(claim.value) ||
    sha256(claim.value.url) !== h["x-native-target-sha256"]
  )
    return null;

  return { attempt: claim.value, response: response.value };
}
