import { Config, Effect, Option, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { lockUnsettledBounty, reopenUnpaidClaims } from "../bounties/account-deletion.ts";
import {
  revokePolarSubscriptionsForDeletion,
  type BillingOverview,
} from "../subscriptions/billing-overview.ts";
import { billingOverview } from "../subscriptions/billing-service.ts";
import { stopStripeForDeletion } from "../subscriptions/stripe-store.ts";
import { detachYardRecords, lockYardsLeftEmpty } from "../yard-os/account-deletion.ts";
import { accountSession } from "./session.ts";
import type { AccountSettingsAction } from "./settings-contract.ts";

interface AccountSettingsState {
  readonly user: {
    readonly id: string;
    readonly name: string;
    readonly email: string;
    readonly image: string | null;
  };
  readonly billing: Exclude<BillingOverview, "stripe-checkout" | "checkout-paused">;
  readonly discord: {
    readonly linked: boolean;
    readonly discordId: string | null;
    readonly appInstalled: boolean;
    readonly appInstallUrl: string | null;
  };
  readonly location: {
    readonly mode: "auto" | "zip";
    readonly zipCode: string | null;
    readonly lat: number | null;
    readonly lng: number | null;
  };
}

export type AccountSettingsReadResult =
  | { readonly ok: true; readonly state: AccountSettingsState }
  | { readonly ok: false; readonly status: 401 | 503; readonly error: string };

export type AccountSettingsActionResult =
  | { readonly ok: true; readonly state?: AccountSettingsState; readonly deleted?: boolean }
  | { readonly ok: false; readonly status: 400 | 401 | 409 | 503; readonly error: string };

/** Fails the deletion transaction, so a refusal keeps every row as it was. */
class DeletionRefused extends Schema.TaggedError<DeletionRefused>()("DeletionRefused", {
  status: Schema.Literals([409, 503]),
  message: Schema.String,
}) {}

const UserSettingsRow = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.String,
  email: Schema.NonEmptyString,
  image: Schema.NullOr(Schema.String),
  discord_id: Schema.NullOr(Schema.String),
  discord_app_installed: Schema.Boolean,
  location_preference_mode: Schema.NullOr(Schema.String),
  location_zip_code: Schema.NullOr(Schema.String),
  location_lat: Schema.NullOr(Schema.Number),
  location_lng: Schema.NullOr(Schema.Number),
});

const DiscordAccountRow = Schema.Struct({
  account_id: Schema.NonEmptyString,
});

const ZipLookup = Schema.Struct({
  places: Schema.Array(
    Schema.Struct({
      latitude: Schema.NonEmptyString,
      longitude: Schema.NonEmptyString,
    }),
  ),
});

const DiscordUserProfile = Schema.Struct({
  avatar: Schema.optional(Schema.NullOr(Schema.String)),
});

const DmChannel = Schema.Struct({ id: Schema.NonEmptyString });

const DISCORD_SNOWFLAKE_RE = /^\d{15,22}$/u;
const ZIP_RE = /^\d{5}$/u;

const backfillDiscordId = Effect.fnUntraced(function* (userId: string, existing: string | null) {
  if (existing && DISCORD_SNOWFLAKE_RE.test(existing)) return existing;

  const sql = yield* SqlClient.SqlClient;

  const [acct] = yield* Schema.decodeUnknownEffect(Schema.Array(DiscordAccountRow))(
    yield* sql`SELECT account_id FROM auth.account WHERE user_id = ${userId} AND provider_id = 'discord' LIMIT 1`,
  );

  if (!acct || !DISCORD_SNOWFLAKE_RE.test(acct.account_id)) return null;

  yield* sql`UPDATE auth."user" SET discord_id = ${acct.account_id}, updated_at = now() WHERE id = ${userId}`;

  return acct.account_id;
});

const loadStateForUser = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [[row], billing, discordClientId] = yield* Effect.all(
    [
      sql`SELECT id, name, email, image, discord_id, discord_app_installed,
        location_preference_mode, location_zip_code, location_lat, location_lng
        FROM auth."user" WHERE id = ${userId}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(UserSettingsRow))),
      ),
      billingOverview(userId),
      Config.option(Config.NonEmptyString("DISCORD_CLIENT_ID")),
    ],
    { concurrency: "unbounded" },
  );

  if (!row) return null;

  const discordId = yield* backfillDiscordId(userId, row.discord_id);

  const appInstallUrl = Option.isSome(discordClientId)
    ? `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(discordClientId.value)}&integration_type=1&scope=applications.commands`
    : null;

  const mode: "auto" | "zip" =
    row.location_preference_mode === "zip" && row.location_zip_code ? "zip" : "auto";

  const state: AccountSettingsState = {
    user: {
      id: row.id,
      name: row.name,
      email: row.email,
      image: row.image,
    },
    billing: billing === "stripe-checkout" || billing === "checkout-paused" ? "none" : billing,
    discord: {
      linked: discordId !== null,
      discordId,
      appInstalled: discordId !== null && row.discord_app_installed,
      appInstallUrl,
    },
    location: {
      mode,
      zipCode: mode === "zip" ? row.location_zip_code : null,
      lat: mode === "zip" ? row.location_lat : null,
      lng: mode === "zip" ? row.location_lng : null,
    },
  };

  return state;
});

export const readAccountSettings = Effect.fnUntraced(function* (
  cookie: string,
  secret: Redacted.Redacted<string>,
): Effect.fn.Return<AccountSettingsReadResult, unknown, SqlClient.SqlClient> {
  const userId = yield* accountSession(cookie, secret);

  if (userId === null)
    return { ok: false, status: 401, error: "Sign in to view account settings." };

  const state = yield* loadStateForUser(userId);

  if (!state) return { ok: false, status: 401, error: "Account not found." };

  return { ok: true, state };
});

export const mutateAccountSettings = Effect.fnUntraced(function* (
  cookie: string,
  secret: Redacted.Redacted<string>,
  action: AccountSettingsAction,
): Effect.fn.Return<AccountSettingsActionResult, unknown, SqlClient.SqlClient> {
  const userId = yield* accountSession(cookie, secret);

  if (userId === null)
    return { ok: false, status: 401, error: "Sign in to update account settings." };

  const sql = yield* SqlClient.SqlClient;

  if (action.kind === "update_location") {
    if (action.mode === "auto") {
      yield* sql`UPDATE auth."user"
        SET location_preference_mode = 'auto', location_zip_code = NULL,
            location_lat = NULL, location_lng = NULL, updated_at = now()
        WHERE id = ${userId}`;

      const state = yield* loadStateForUser(userId);

      return state ? { ok: true, state } : { ok: false, status: 401, error: "Account not found." };
    }

    const zip = action.zipCode.trim();

    if (!ZIP_RE.test(zip))
      return { ok: false, status: 400, error: "Enter a valid 5-digit US ZIP code." };

    const lookup = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(`https://api.zippopotam.us/us/${zip}`, {
          headers: { accept: "application/json" },
          signal,
        });

        if (response.status === 404) return { kind: "invalid" as const };

        if (!response.ok) return { kind: "error" as const };

        return { kind: "ok" as const, data: await response.json() };
      },
      catch: () => ({ kind: "error" as const }),
    }).pipe(
      Effect.timeout("5 seconds"),
      Effect.catch(() => Effect.succeed({ kind: "error" as const })),
    );

    if (lookup.kind === "invalid")
      return { ok: false, status: 400, error: "Enter a valid 5-digit US ZIP code." };

    if (lookup.kind !== "ok")
      return { ok: false, status: 503, error: "Could not verify that ZIP code right now." };

    const decoded = Schema.decodeUnknownOption(ZipLookup)(lookup.data);
    const place = Option.isSome(decoded) ? decoded.value.places[0] : undefined;
    const lat = place ? Number.parseFloat(place.latitude) : Number.NaN;
    const lng = place ? Number.parseFloat(place.longitude) : Number.NaN;

    if (!Number.isFinite(lat) || !Number.isFinite(lng))
      return { ok: false, status: 503, error: "Could not verify that ZIP code right now." };

    yield* sql`UPDATE auth."user"
      SET location_preference_mode = 'zip', location_zip_code = ${zip},
          location_lat = ${lat}, location_lng = ${lng}, updated_at = now()
      WHERE id = ${userId}`;

    const state = yield* loadStateForUser(userId);

    return state ? { ok: true, state } : { ok: false, status: 401, error: "Account not found." };
  }

  if (action.kind === "refresh_avatar") {
    const [row] = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ discord_id: Schema.NullOr(Schema.String) })),
    )(yield* sql`SELECT discord_id FROM auth."user" WHERE id = ${userId}`);

    if (!row) return { ok: false, status: 401, error: "Account not found." };

    const discordId = yield* backfillDiscordId(userId, row.discord_id);
    const botToken = yield* Config.option(Config.Redacted("DISCORD_BOT_TOKEN"));

    if (discordId && Option.isSome(botToken) && Redacted.value(botToken.value)) {
      const botHeader = "Bot " + Redacted.value(botToken.value);

      const freshAvatar = yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(`https://discord.com/api/v10/users/${discordId}`, {
            headers: { authorization: botHeader, accept: "application/json" },
            signal,
          });

          if (!response.ok) return null;

          const decoded = Schema.decodeUnknownOption(DiscordUserProfile)(await response.json());
          const avatar = Option.isSome(decoded) ? decoded.value.avatar : null;

          if (!avatar) return null;
          const ext = avatar.startsWith("a_") ? "gif" : "png";

          return `https://cdn.discordapp.com/avatars/${discordId}/${avatar}.${ext}`;
        },
        catch: () => null,
      }).pipe(
        Effect.timeout("5 seconds"),
        Effect.catch(() => Effect.succeed(null)),
      );

      if (freshAvatar) {
        yield* sql`UPDATE auth."user" SET image = ${freshAvatar}, updated_at = now() WHERE id = ${userId}`;
      }
    }

    const state = yield* loadStateForUser(userId);

    return state ? { ok: true, state } : { ok: false, status: 401, error: "Account not found." };
  }

  if (action.kind === "verify_discord") {
    const [row] = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ discord_id: Schema.NullOr(Schema.String) })),
    )(yield* sql`SELECT discord_id FROM auth."user" WHERE id = ${userId}`);

    if (!row) return { ok: false, status: 401, error: "Account not found." };

    const discordId = yield* backfillDiscordId(userId, row.discord_id);

    if (!discordId)
      return {
        ok: false,
        status: 400,
        error: "Link your Discord account first before verifying Discord DMs.",
      };

    const botToken = yield* Config.option(Config.Redacted("DISCORD_BOT_TOKEN"));

    if (Option.isNone(botToken) || !Redacted.value(botToken.value))
      return {
        ok: false,
        status: 503,
        error: "Discord notifications are temporarily unavailable.",
      };

    const botHeader = "Bot " + Redacted.value(botToken.value);

    const dmResult = yield* Effect.tryPromise({
      try: async (signal) => {
        const open = await fetch("https://discord.com/api/v10/users/@me/channels", {
          method: "POST",
          headers: { authorization: botHeader, "content-type": "application/json" },
          body: JSON.stringify({ recipient_id: discordId }),
          signal,
        });

        if (!open.ok) return { ok: false as const, status: open.status };

        const parsed = Schema.decodeUnknownOption(DmChannel)(await open.json());

        if (Option.isNone(parsed)) return { ok: false as const, status: 502 };

        const send = await fetch(
          `https://discord.com/api/v10/channels/${encodeURIComponent(parsed.value.id)}/messages`,
          {
            method: "POST",
            headers: { authorization: botHeader, "content-type": "application/json" },
            body: JSON.stringify({
              content:
                "Junkyard Index Discord alerts are connected! You can now enable Discord alerts on your saved searches.",
            }),
            signal,
          },
        );

        return { ok: send.ok, status: send.status };
      },
      catch: () => ({ ok: false as const, status: 503 }),
    }).pipe(
      Effect.timeout("8 seconds"),
      Effect.catch(() => Effect.succeed({ ok: false as const, status: 503 })),
    );

    if (!dmResult.ok) {
      return {
        ok: false,
        status: dmResult.status === 403 ? 409 : 503,
        error:
          dmResult.status === 403
            ? "Could not send a test DM. Install the Junkyard Index Discord app first, then try verifying again."
            : "Could not send a test Discord DM right now. Please try again.",
      };
    }

    yield* sql`UPDATE auth."user" SET discord_app_installed = true, updated_at = now() WHERE id = ${userId}`;

    const state = yield* loadStateForUser(userId);

    return state ? { ok: true, state } : { ok: false, status: 401, error: "Account not found." };
  }

  if (action.kind === "disconnect_discord") {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE auth."user" SET discord_app_installed = false, updated_at = now() WHERE id = ${userId}`;
        yield* sql`UPDATE alerts.saved_search
          SET discord_alerts_enabled = false, discord_alerts_paused_for_billing = false,
            discord_config_version = discord_config_version + 1, updated_at = clock_timestamp()
          WHERE user_id = ${userId} AND (discord_alerts_enabled OR discord_alerts_paused_for_billing)`;
        yield* sql`UPDATE alerts.search_notification_intent
          SET status = 'cancelled', cancelled_at = clock_timestamp(), claim_token = NULL, last_error = 'channel_no_longer_eligible'
          WHERE user_id = ${userId} AND channel = 'discord' AND delivered_at IS NULL AND cancelled_at IS NULL`;
      }),
    );

    const state = yield* loadStateForUser(userId);

    return state ? { ok: true, state } : { ok: false, status: 401, error: "Account not found." };
  }

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        // Block a concurrent first checkout from inserting a new customer binding.
        const [owner] = yield* sql`SELECT id FROM auth."user" WHERE id=${userId} FOR UPDATE`;

        if (!owner)
          return {
            ok: false,
            status: 401,
            error: "Account not found.",
          } satisfies AccountSettingsActionResult;

        const unsettledBounty = yield* lockUnsettledBounty(userId);

        if (unsettledBounty !== null)
          return yield* new DeletionRefused({
            status: 409,
            message: unsettledBounty + " Your account and billing have not changed.",
          });

        const emptyYards = yield* lockYardsLeftEmpty(userId);

        if (emptyYards.length > 0)
          return yield* new DeletionRefused({
            status: 409,
            message: `You are the only member of ${emptyYards.join(", ")}. Invite another owner in Yard OS, or contact support to close the yard, then delete your account. Your account and billing have not changed.`,
          });

        // Billing cannot be restored, so everything that may fail in the database runs first.
        yield* detachYardRecords(userId);
        yield* reopenUnpaidClaims(userId);
        yield* sql`DELETE FROM alerts.saved_search WHERE user_id = ${userId}`;

        const productionWrites = yield* Config.Boolean("JUNKYARD_PRODUCTION_WRITES").pipe(
          Config.withDefault(false),
        );

        const previewWrites = yield* Config.Boolean("JUNKYARD_PREVIEW_WRITES").pipe(
          Config.withDefault(false),
        );

        if (productionWrites || !previewWrites) {
          const stripe = yield* stopStripeForDeletion(userId).pipe(Effect.option);

          if (Option.isSome(stripe) && stripe.value === "pending")
            return yield* new DeletionRefused({
              status: 409,
              message:
                "Your account is still active. Finish checkout or let it expire before deleting your account.",
            });

          if (Option.isNone(stripe) || !(yield* revokePolarSubscriptionsForDeletion(userId)))
            return yield* new DeletionRefused({
              status: 503,
              message:
                "We couldn’t confirm that billing has stopped. Your account is still active. Try again or contact support.",
            });
        }

        yield* sql`DELETE FROM billing.stripe_customer WHERE user_id = ${userId}`;
        yield* sql`DELETE FROM auth."user" WHERE id = ${userId}`;

        return { ok: true, deleted: true } satisfies AccountSettingsActionResult;
      }),
    )
    .pipe(
      Effect.catchTag("DeletionRefused", (refusal) =>
        Effect.succeed({
          ok: false,
          status: refusal.status,
          error: refusal.message,
        } satisfies AccountSettingsActionResult),
      ),
    );
});
