import { createHmac, timingSafeEqual } from "node:crypto";
import { ByteSize, Config, Effect, Option, Redacted, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { emitOpsWebhook } from "../telemetry/ops-webhook.ts";

const WEBHOOK_TOLERANCE_SECONDS = 300;
const WEBHOOK_SECRET_PREFIX = "whsec_";

const RecipientObject = Schema.Struct({ address: Schema.String });
const RecipientList = Schema.Array(Schema.Union([Schema.String, RecipientObject]));

const NightmailInboundEvent = Schema.Struct({
  id: Schema.NonEmptyString,
  type: Schema.NonEmptyString,
  data: Schema.optionalKey(
    Schema.Struct({
      test: Schema.optionalKey(Schema.Boolean),
      messageId: Schema.optionalKey(Schema.String),
      id: Schema.optionalKey(Schema.String),
      threadId: Schema.optionalKey(Schema.String),
      to: Schema.optionalKey(Schema.Union([Schema.String, RecipientList])),
      address: Schema.optionalKey(Schema.String),
      subject: Schema.optionalKey(Schema.String),
    }),
  ),
});

export interface NightmailWebhookHeaders {
  readonly "webhook-id"?: string | undefined;
  readonly "webhook-timestamp"?: string | undefined;
  readonly "webhook-signature"?: string | undefined;
}

export function verifyNightmailWebhookSignature(params: {
  readonly secret: string;
  readonly headers: NightmailWebhookHeaders;
  readonly rawBody: string;
  readonly nowMs?: number | undefined;
}): boolean {
  const id = params.headers["webhook-id"]?.trim();
  const timestamp = params.headers["webhook-timestamp"]?.trim();
  const signatureHeader = params.headers["webhook-signature"]?.trim();

  if (!id || !timestamp || !signatureHeader) return false;

  if (!/^\d+$/u.test(timestamp)) return false;

  if (!params.secret.startsWith(WEBHOOK_SECRET_PREFIX)) return false;

  const nowSeconds = (params.nowMs ?? Date.now()) / 1000;

  if (Math.abs(nowSeconds - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) return false;

  const key = Buffer.from(params.secret.slice(WEBHOOK_SECRET_PREFIX.length), "base64");

  if (key.length !== 32) return false;

  const expected = createHmac("sha256", key)
    .update(`${id}.${timestamp}.${params.rawBody}`)
    .digest();

  return signatureHeader.split(/\s+/u).some((part) => {
    const comma = part.indexOf(",");

    if (comma <= 0) return false;

    const version = part.slice(0, comma);
    const encoded = part.slice(comma + 1);

    if (version !== "v1" || !encoded) return false;

    const given = Buffer.from(encoded, "base64");

    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

function summarizeRecipient(
  data: NonNullable<(typeof NightmailInboundEvent.Type)["data"]>,
): string {
  if (data.address?.trim()) return data.address.trim().slice(0, 120);

  if (Schema.is(Schema.String)(data.to) && data.to.trim()) return data.to.trim().slice(0, 120);

  if (Schema.is(RecipientList)(data.to) && data.to.length > 0) {
    const first: unknown = data.to[0];

    if (Schema.is(Schema.String)(first)) return first.trim().slice(0, 120);

    if (Schema.is(RecipientObject)(first)) return first.address.trim().slice(0, 120);
  }

  return "support@reply.junkyardindex.com";
}

function sanitizeSubject(subject: string | undefined): string {
  return (subject ?? "(no subject)")
    .replace(/[\r\n]+/gu, " ")
    .trim()
    .slice(0, 120);
}

export const receiveNightmailWebhook = Effect.gen(function* () {
  const secret = yield* Config.option(Config.Redacted("NIGHTMAIL_WEBHOOK_SECRET"));

  if (Option.isNone(secret)) return HttpServerResponse.empty({ status: 503 });

  const request = yield* HttpServerRequest.HttpServerRequest;

  const rawBody = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(512)),
    Effect.option,
  );

  if (Option.isNone(rawBody)) return HttpServerResponse.empty({ status: 400 });

  const valid = verifyNightmailWebhookSignature({
    secret: Redacted.value(secret.value),
    headers: {
      "webhook-id": request.headers["webhook-id"],
      "webhook-timestamp": request.headers["webhook-timestamp"],
      "webhook-signature": request.headers["webhook-signature"],
    },
    rawBody: rawBody.value,
  });

  if (!valid) return HttpServerResponse.empty({ status: 401 });

  let parsedJson: unknown;

  try {
    parsedJson = JSON.parse(rawBody.value);
  } catch {
    return HttpServerResponse.empty({ status: 400 });
  }

  const decoded = Schema.decodeUnknownOption(NightmailInboundEvent)(parsedJson);

  if (Option.isNone(decoded)) return HttpServerResponse.empty({ status: 204 });

  const event = decoded.value;

  if (event.type === "message.received" && event.data && event.data.test !== true) {
    yield* emitOpsWebhook({
      event: "mail.inbound",
      key: event.id,
      data: {
        messageId: (event.data.messageId ?? event.data.id ?? event.id).slice(0, 80),
        threadId: (event.data.threadId ?? "").slice(0, 80),
        to: summarizeRecipient(event.data),
        subject: sanitizeSubject(event.data.subject),
      },
    });
  }

  return HttpServerResponse.empty({ status: 204 });
});
