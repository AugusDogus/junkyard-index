import { Config, Effect, Option, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  extractUnsubscribeUrl,
  nightmailBaseUrlConfig,
  sendNightmailEmail,
} from "../infrastructure/nightmail.ts";
import type { EmailDeliveryContext } from "./render-email.ts";
import type { RenderedMessage } from "./render.ts";

class LiveDeliveryError extends Schema.TaggedError<LiveDeliveryError>()("LiveDeliveryError", {
  message: Schema.String,
}) {}

export interface LiveDeliveryConfig {
  readonly nightmailApiKey: Redacted.Redacted<string>;
  readonly nightmailFromEmail: string;
  readonly nightmailBaseUrl: string;
  readonly unsubscribeSecret: Redacted.Redacted<string>;
  readonly discordBotToken: Redacted.Redacted<string>;
}

export const liveDeliveryConfig = Effect.gen(function* () {
  const mode = yield* Config.String("ALERT_DELIVERY_MODE").pipe(Config.withDefault("capture"));

  if (mode !== "live") return Option.none<LiveDeliveryConfig>();

  const nightmailApiKey = yield* Config.option(Config.Redacted("NIGHTMAIL_API_KEY"));

  const nightmailFromEmail = yield* Config.NonEmptyString("NIGHTMAIL_FROM_EMAIL").pipe(
    Config.withDefault("alerts@junkyardindex.com"),
  );

  const nightmailBaseUrl = yield* nightmailBaseUrlConfig;

  const unsubscribeSecret = yield* Config.option(Config.Redacted("PARALLEL_UNSUBSCRIBE_SECRET"));
  const discordBotToken = yield* Config.option(Config.Redacted("DISCORD_BOT_TOKEN"));

  if (Option.isNone(nightmailApiKey) || Option.isNone(unsubscribeSecret))
    return Option.none<LiveDeliveryConfig>();

  return Option.some<LiveDeliveryConfig>({
    nightmailApiKey: nightmailApiKey.value,
    nightmailFromEmail,
    nightmailBaseUrl,
    unsubscribeSecret: unsubscribeSecret.value,
    discordBotToken: Option.getOrElse(discordBotToken, () => Redacted.make("")),
  });
});

export const liveEmailContext = (
  userId: string,
  config: LiveDeliveryConfig,
): EmailDeliveryContext => ({
  origin: "https://junkyardindex.com",
  unsubscribeKey: Redacted.value(config.unsubscribeSecret),
  accountId: userId,
});

const RecipientRow = Schema.Struct({
  email: Schema.NonEmptyString,
  discord_id: Schema.NullOr(Schema.NonEmptyString),
});

const DmChannel = Schema.Struct({ id: Schema.NonEmptyString });

export interface AlertRecipient {
  readonly email: string;
  readonly discord_id: string | null;
}

export const readAlertRecipient = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [recipient] = yield* Schema.decodeUnknownEffect(Schema.Array(RecipientRow))(
    yield* sql`SELECT email, discord_id FROM auth."user" WHERE id = ${userId}`,
  ).pipe(
    Effect.mapError(() => new LiveDeliveryError({ message: "Could not read alert recipient." })),
  );

  if (!recipient) return yield* new LiveDeliveryError({ message: "Alert recipient not found." });

  return recipient;
});

export const sendSingleLiveMessage = Effect.fnUntraced(function* (
  recipient: AlertRecipient,
  item: RenderedMessage,
  config: LiveDeliveryConfig,
  transport: typeof fetch = fetch,
) {
  if (item.channel === "email") {
    yield* sendNightmailEmail(
      {
        apiKey: config.nightmailApiKey,
        baseUrl: config.nightmailBaseUrl,
        from: "Junkyard Index <" + config.nightmailFromEmail + ">",
        to: [recipient.email],
        replyTo: ["support@reply.junkyardindex.com"],
        subject: item.message.subject,
        html: item.message.html,
        text: item.message.text,
        unsubscribeUrl: extractUnsubscribeUrl(item.message.headers),
        idempotencyKey: item.groupId,
      },
      transport,
    ).pipe(Effect.mapError((error) => new LiveDeliveryError({ message: error.message })));

    return;
  }

  const token = Redacted.value(config.discordBotToken);

  if (!token)
    return yield* new LiveDeliveryError({ message: "DISCORD_BOT_TOKEN is not configured." });

  if (!recipient.discord_id)
    return yield* new LiveDeliveryError({ message: "Alert recipient has no Discord ID." });

  const botHeader = "Bot " + token;

  const channelId = yield* Effect.tryPromise({
    try: async (signal) => {
      const open = await transport("https://discord.com/api/v10/users/@me/channels", {
        method: "POST",
        headers: { authorization: botHeader, "content-type": "application/json" },
        body: JSON.stringify({ recipient_id: recipient.discord_id }),
        signal,
      });

      if (!open.ok) throw new Error("Discord DM channel returned HTTP " + String(open.status));

      return open.json();
    },
    catch: (cause) =>
      new LiveDeliveryError({
        message: cause instanceof Error ? cause.message : "Discord DM open failed.",
      }),
  }).pipe(
    Effect.flatMap((json) =>
      Schema.decodeUnknownEffect(DmChannel)(json).pipe(
        Effect.mapError(() => new LiveDeliveryError({ message: "Invalid Discord DM channel." })),
      ),
    ),
    Effect.map((row) => row.id),
  );

  yield* Effect.tryPromise({
    try: async (signal) => {
      const send = await transport(
        "https://discord.com/api/v10/channels/" + encodeURIComponent(channelId) + "/messages",
        {
          method: "POST",
          headers: { authorization: botHeader, "content-type": "application/json" },
          body: JSON.stringify(item.message),
          signal,
        },
      );

      if (!send.ok) throw new Error("Discord send returned HTTP " + String(send.status));
    },
    catch: (cause) =>
      new LiveDeliveryError({
        message: cause instanceof Error ? cause.message : "Discord delivery failed.",
      }),
  });
});
