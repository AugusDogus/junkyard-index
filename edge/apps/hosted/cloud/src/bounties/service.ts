import type { BountyBoardState, BountyCommand } from "@junkyard-index/hosted-cloud-web/bounties";
import { Config, Effect, Option, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sessionIdentity } from "../account/session.ts";
import { liveFormMailConfig } from "../forms/inbox.ts";
import { sendNightmailEmail } from "../infrastructure/nightmail.ts";
import { emitOpsWebhook } from "../telemetry/ops-webhook.ts";
import {
  type BountyListFilter,
  BountyProblem,
  canUploadProofPhoto,
  listBountyBoard,
  mutateBounty,
} from "./store.ts";

export type BountyReadResult =
  | { readonly ok: true; readonly state: BountyBoardState }
  | { readonly ok: false; readonly status: 503; readonly message: string };

export type BountyMutateResult =
  | { readonly ok: true; readonly id: string; readonly status: string }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 404 | 409 | 503;
      readonly message: string;
    };

const RecipientRow = Schema.Struct({
  email: Schema.NonEmptyString,
  discord_id: Schema.NullOr(Schema.NonEmptyString),
});

const DmChannel = Schema.Struct({ id: Schema.NonEmptyString });

function displayNameFor(name: string, email: string): string {
  const cleaned = name.trim();

  if (cleaned) {
    const parts = cleaned.split(/\s+/u);

    return parts.length > 1 ? `${parts[0]} ${parts[1]?.[0] ?? ""}.` : cleaned.slice(0, 40);
  }

  return email.split("@")[0]?.slice(0, 40) || "Member";
}

const sendCounterpartyNotification = Effect.fnUntraced(function* (
  userId: string,
  subject: string,
  text: string,
) {
  const mail = yield* liveFormMailConfig;

  if (Option.isNone(mail)) return;

  const sql = yield* SqlClient.SqlClient;

  const [recipient] = yield* Schema.decodeUnknownEffect(Schema.Array(RecipientRow))(
    yield* sql`SELECT email, discord_id FROM auth."user" WHERE id = ${userId}`,
  ).pipe(Effect.orElseSucceed(() => []));

  if (!recipient) return;

  yield* sendNightmailEmail({
    apiKey: mail.value.nightmailApiKey,
    baseUrl: mail.value.baseUrl,
    from: `Junkyard Index Bounties <${mail.value.fromEmail}>`,
    to: [recipient.email],
    subject,
    text,
    html: `<p>${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</p>`,
  }).pipe(Effect.ignore);

  const botToken = yield* Config.option(Config.Redacted("DISCORD_BOT_TOKEN"));

  if (recipient.discord_id && Option.isSome(botToken) && Redacted.value(botToken.value).trim()) {
    const token = Redacted.value(botToken.value).trim();

    yield* Effect.tryPromise({
      try: async (signal) => {
        const dmRes = await fetch("https://discord.com/api/v10/users/@me/channels", {
          method: "POST",
          headers: {
            authorization: "Bot " + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ recipient_id: recipient.discord_id }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
        });

        if (!dmRes.ok) return;
        const channel = Schema.decodeUnknownOption(DmChannel)(await dmRes.json());

        if (Option.isNone(channel)) return;

        await fetch(`https://discord.com/api/v10/channels/${channel.value.id}/messages`, {
          method: "POST",
          headers: {
            authorization: "Bot " + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ content: `**${subject}**\n${text}` }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
        });
      },
      catch: () => undefined,
    }).pipe(Effect.ignore);
  }
});

const NameRow = Schema.Struct({
  name: Schema.NullOr(Schema.String),
});

const readDisplayName = Effect.fnUntraced(function* (userId: string, email: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(NameRow))(
    yield* sql`SELECT name FROM auth."user" WHERE id = ${userId}`,
  ).pipe(Effect.orElseSucceed(() => []));

  return displayNameFor(row?.name ?? "", email);
});

export const readBountyBoard = Effect.fnUntraced(function* (
  cookie: string,
  filter: BountyListFilter,
  secret: Redacted.Redacted<string>,
) {
  return yield* Effect.gen(function* () {
    const identity = cookie ? yield* sessionIdentity(cookie, secret) : null;

    const viewer = identity
      ? { id: identity.id, displayName: yield* readDisplayName(identity.id, identity.email) }
      : null;

    const stripeConnectLive = yield* Config.Boolean("JUNKYARD_BOUNTY_STRIPE_CONNECT").pipe(
      Config.withDefault(false),
    );

    const state = yield* listBountyBoard(filter, viewer, stripeConnectLive);

    return { ok: true as const, state };
  }).pipe(
    Effect.catch(() =>
      Effect.succeed({
        ok: false as const,
        status: 503 as const,
        message: "Bounty board is temporarily unavailable.",
      }),
    ),
  );
});

export const writeBountyBoard = Effect.fnUntraced(function* (
  cookie: string,
  command: BountyCommand,
  secret: Redacted.Redacted<string>,
) {
  return yield* Effect.gen(function* () {
    const identity = cookie ? yield* sessionIdentity(cookie, secret) : null;

    if (!identity)
      return {
        ok: false as const,
        status: 401 as const,
        message: "Sign in to post bounties or submit puller offers.",
      };

    const name = yield* readDisplayName(identity.id, identity.email);
    const outcome = yield* mutateBounty(identity.id, name, command);

    yield* emitOpsWebhook({
      event: "bounty.event",
      key: `${outcome.action}:${outcome.id}`,
      data: {
        action: outcome.action,
        bountyId: outcome.id,
        status: outcome.status,
      },
    }).pipe(Effect.ignore);

    if (outcome.notifyUserId && outcome.notifySubject && outcome.notifyText) {
      yield* sendCounterpartyNotification(
        outcome.notifyUserId,
        outcome.notifySubject,
        outcome.notifyText,
      );
    }

    return { ok: true as const, id: outcome.id, status: outcome.status };
  }).pipe(
    Effect.catchTag("BountyProblem", (problem: BountyProblem) =>
      Effect.succeed({
        ok: false as const,
        status: problem.status,
        message: problem.message,
      }),
    ),
    Effect.catch(() =>
      Effect.succeed({
        ok: false as const,
        status: 503 as const,
        message: "Could not complete bounty action right now.",
      }),
    ),
  );
});

export const authorizeBountyProofUpload = Effect.fnUntraced(function* (
  cookie: string,
  bountyId: string,
  secret: Redacted.Redacted<string>,
) {
  return yield* Effect.gen(function* () {
    const identity = cookie ? yield* sessionIdentity(cookie, secret) : null;

    if (!identity) return false;

    return yield* canUploadProofPhoto(identity.id, bountyId);
  }).pipe(Effect.orElseSucceed(() => false));
});
