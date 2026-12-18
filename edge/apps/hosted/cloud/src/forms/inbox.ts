import { Config, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { nightmailBaseUrlConfig, sendNightmailEmail } from "../infrastructure/nightmail.ts";
import { emitOpsWebhook } from "../telemetry/ops-webhook.ts";
import { type Contact, normalizedWebsite, type YardRequest } from "./input.ts";

class FormDeliveryError extends Schema.TaggedError<FormDeliveryError>()("FormDeliveryError", {
  message: Schema.String,
}) {}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeSubject(text: string): string {
  return text
    .replace(/[\r\n]+/gu, " ")
    .trim()
    .slice(0, 120);
}

export const liveFormMailConfig = Effect.gen(function* () {
  const prodWrites = yield* Config.Boolean("JUNKYARD_PRODUCTION_WRITES").pipe(
    Config.withDefault(false),
  );

  if (!prodWrites) return Option.none();

  const nightmailApiKey = yield* Config.option(Config.Redacted("NIGHTMAIL_API_KEY"));

  if (Option.isNone(nightmailApiKey)) return Option.none();

  const fromEmail = yield* Config.NonEmptyString("NIGHTMAIL_FROM_EMAIL").pipe(
    Config.withDefault("support@junkyardindex.com"),
  );

  const contactEmail = yield* Config.NonEmptyString("CONTACT_EMAIL").pipe(
    Config.withDefault("augie@junkyardindex.com"),
  );

  const baseUrl = yield* nightmailBaseUrlConfig;

  return Option.some({
    nightmailApiKey: nightmailApiKey.value,
    fromEmail,
    contactEmail,
    baseUrl,
  });
});

export const receiveContact = Effect.fnUntraced(function* (
  input: typeof Contact.Type,
  transport: typeof fetch = fetch,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO form_test_inbox.contact (name,email,message) VALUES (${input.name},${input.email},${input.message})`;

  const mail = yield* liveFormMailConfig;

  if (Option.isSome(mail)) {
    yield* sendNightmailEmail(
      {
        apiKey: mail.value.nightmailApiKey,
        baseUrl: mail.value.baseUrl,
        from: `Junkyard Index Contact <${mail.value.fromEmail}>`,
        to: [mail.value.contactEmail],
        replyTo: [input.email],
        subject: `Contact Form: ${sanitizeSubject(input.name)}`,
        text: `Name: ${input.name}\nEmail: ${input.email}\n\nMessage:\n${input.message}`,
        html: `<h2>New Contact Form Submission</h2><p><strong>Name:</strong> ${escapeHtml(input.name)}</p><p><strong>Email:</strong> ${escapeHtml(input.email)}</p><hr /><p><strong>Message:</strong></p><p style="white-space: pre-wrap;">${escapeHtml(input.message)}</p>`,
      },
      transport,
    ).pipe(Effect.mapError((error) => new FormDeliveryError({ message: error.message })));

    yield* emitOpsWebhook(
      {
        event: "form.contact",
        key: new Date().toISOString().slice(0, 16),
        data: { name: sanitizeSubject(input.name).slice(0, 80) },
      },
      transport,
    );
  }
});

export const receiveYard = Effect.fnUntraced(function* (
  input: typeof YardRequest.Type,
  userId: string | null,
  rateKey: string,
  transport: typeof fetch = fetch,
) {
  const sql = yield* SqlClient.SqlClient;
  const website = normalizedWebsite(input);

  const id = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${rateKey}, 0))`;

      const rows = yield* sql`INSERT INTO form_test_inbox.yard_request
      (yard_name,website,requester_email,client_distinct_id,user_id,rate_key)
      SELECT ${input.yardName},${website},${input.requesterEmail ?? null},${input.clientDistinctId ?? null},${userId},${rateKey}
      WHERE (SELECT COUNT(*) FROM form_test_inbox.yard_request
        WHERE rate_key=${rateKey} AND received_at > clock_timestamp() - interval '1 hour') < 3
      RETURNING id`;

      const ids = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ id: Schema.String.check(Schema.isUUID(4)) })),
      )(rows);

      return ids[0]?.id ?? null;
    }),
  );

  if (id !== null) {
    const mail = yield* liveFormMailConfig;

    if (Option.isSome(mail)) {
      yield* sendNightmailEmail(
        {
          apiKey: mail.value.nightmailApiKey,
          baseUrl: mail.value.baseUrl,
          from: `Junkyard Index <${mail.value.fromEmail}>`,
          to: [mail.value.contactEmail],
          replyTo: input.requesterEmail ? [input.requesterEmail] : undefined,
          subject: `Yard Request: ${sanitizeSubject(input.yardName)}`,
          text: `Yard: ${input.yardName}\nWebsite: ${website ?? "(none)"}\nRequester: ${input.requesterEmail ?? "(none)"}\nUser ID: ${userId ?? "(guest)"}\nRequest ID: ${id}`,
          html: `<h2>New Yard Request</h2><p><strong>Yard:</strong> ${escapeHtml(input.yardName)}</p><p><strong>Website:</strong> ${escapeHtml(website ?? "(none)")}</p><p><strong>Requester:</strong> ${escapeHtml(input.requesterEmail ?? "(none)")}</p><p><strong>User ID:</strong> ${escapeHtml(userId ?? "(guest)")}</p>`,
        },
        transport,
      ).pipe(Effect.ignore);

      yield* emitOpsWebhook(
        {
          event: "form.yard_request",
          key: id,
          data: {
            requestId: id,
            yardName: sanitizeSubject(input.yardName).slice(0, 120),
            website,
          },
        },
        transport,
      );
    }
  }

  return id;
});
