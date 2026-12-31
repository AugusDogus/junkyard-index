import { kyselyAdapter } from "@better-auth/kysely-adapter";
import {
  linkSegment,
  mutedBlock,
  paragraphBlock,
  primaryButtonBlock,
  renderEmailLayout,
  textSegment,
} from "@junkyard-index/email";
import { betterAuth } from "better-auth/minimal";
import { oAuthProxy } from "better-auth/plugins/oauth-proxy";
import { Config, Effect, Option, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  type CompiledQuery,
  type DatabaseConnection,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";
import { PreviewOrigin } from "../infrastructure/marketing-ingress.ts";
import { nightmailBaseUrlConfig, sendNightmailEmail } from "../infrastructure/nightmail.ts";
import { credentialOptions } from "./credential-options.ts";

class AuthHandlerError extends Schema.TaggedError<AuthHandlerError>()("AuthHandlerError", {
  message: Schema.String,
}) {}

const PRODUCTION_URL = "https://junkyardindex.com";

export interface LiveAuthConfig {
  readonly previewMode: boolean;
  readonly secret: Redacted.Redacted<string>;
  readonly discordClientId: string;
  readonly discordClientSecret: Redacted.Redacted<string>;
  readonly nightmailApiKey: Redacted.Redacted<string>;
  readonly nightmailFromEmail: string;
  readonly nightmailBaseUrl: string;
}

export const liveAuthConfig = Effect.gen(function* () {
  const productionWrites = yield* Config.Boolean("JUNKYARD_PRODUCTION_WRITES").pipe(
    Config.withDefault(false),
  );

  const previewWrites = yield* Config.Boolean("JUNKYARD_PREVIEW_WRITES").pipe(
    Config.withDefault(false),
  );

  if (!productionWrites && !previewWrites) return Option.none<LiveAuthConfig>();

  const secret = yield* Config.Redacted("PARALLEL_AUTH_SECRET");
  const discordClientId = yield* Config.option(Config.NonEmptyString("DISCORD_CLIENT_ID"));
  const discordClientSecret = yield* Config.option(Config.Redacted("DISCORD_CLIENT_SECRET"));
  const nightmailApiKey = yield* Config.option(Config.Redacted("NIGHTMAIL_API_KEY"));

  const nightmailFromEmail = yield* Config.NonEmptyString("NIGHTMAIL_FROM_EMAIL").pipe(
    Config.withDefault("alerts@junkyardindex.com"),
  );

  const nightmailBaseUrl = yield* nightmailBaseUrlConfig;

  if (Option.isNone(discordClientId) || Option.isNone(discordClientSecret))
    return Option.none<LiveAuthConfig>();

  return Option.some<LiveAuthConfig>({
    previewMode: !productionWrites && previewWrites,
    secret,
    discordClientId: discordClientId.value,
    discordClientSecret: discordClientSecret.value,
    nightmailApiKey: Option.getOrElse(nightmailApiKey, () => Redacted.make("")),
    nightmailFromEmail,
    nightmailBaseUrl,
  });
});

export function resolveAuthOrigins(requestUrl: string, previewMode: boolean) {
  if (!previewMode) {
    return {
      baseURL: PRODUCTION_URL,
      currentURL: PRODUCTION_URL,
      trustedOrigins: [PRODUCTION_URL, "https://www.junkyardindex.com"],
    } as const;
  }

  const origin = URL.parse(requestUrl)?.origin;

  if (!origin || !Schema.is(PreviewOrigin)(origin)) return null;

  return {
    baseURL: origin,
    currentURL: origin,
    trustedOrigins: [origin],
  } as const;
}

function writableAuthDatabase(connection: DatabaseConnection) {
  class WritableDriver extends DummyDriver {
    override async acquireConnection() {
      return connection;
    }
  }

  return new Kysely<unknown>({
    dialect: {
      createDriver: () => new WritableDriver(),
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }).withSchema("auth");
}

export async function sendPasswordResetEmail(
  apiKey: Redacted.Redacted<string>,
  fromEmail: string,
  toEmail: string,
  resetUrl: string,
  baseUrl?: string,
  transport: typeof fetch = fetch,
) {
  if (!Redacted.value(apiKey)) return;

  await Effect.runPromise(
    sendNightmailEmail(
      {
        apiKey,
        baseUrl,
        from: "Junkyard Index <" + fromEmail + ">",
        to: [toEmail],
        replyTo: ["support@junkyardindex.com"],
        subject: "Reset your password",
        text: "Reset your Junkyard Index password using this link:\n\n" + resetUrl,
        html: renderEmailLayout({
          preview: "Reset your Junkyard Index password",
          heading: "Reset your password",
          blocks: [
            paragraphBlock([
              textSegment(
                "We received a request to reset your password for your Junkyard Index account. Click the button below to set a new password.",
              ),
            ]),
            primaryButtonBlock("Reset password", resetUrl, "left"),
            mutedBlock([
              textSegment(
                "This link will expire in 1 hour. If you didn't request a password reset, you can safely ignore this email.",
              ),
            ]),
          ],
          footer: [
            {
              segments: [
                textSegment(
                  "If the button above doesn't work, copy and paste this link into your browser:",
                ),
              ],
            },
            {
              breakAll: true,
              segments: [linkSegment(resetUrl, resetUrl)],
            },
          ],
        }),
      },
      transport,
    ).pipe(
      Effect.mapError(
        (error) => new Error("Password reset email delivery failed: " + error.message),
      ),
    ),
  );
}

export const handleLiveAuthRequest = Effect.fnUntraced(function* (
  request: Request,
  config: LiveAuthConfig,
) {
  const sql = yield* SqlClient.SqlClient;
  const context = yield* Effect.context<never>();

  return yield* Effect.tryPromise({
    try: async (signal) => {
      const executeQuery = async <R>(query: CompiledQuery) => {
        const rows = await Effect.runPromiseWith(context)(
          sql.unsafe<R & object>(query.sql, query.parameters),
          { signal },
        );

        return { rows: [...rows] };
      };

      const db = writableAuthDatabase({
        executeQuery,
        async *streamQuery<R>(query: CompiledQuery) {
          yield await executeQuery<R>(query);
        },
      });

      const options = credentialOptions({
        sendReset: (email, url) =>
          sendPasswordResetEmail(
            config.nightmailApiKey,
            config.nightmailFromEmail,
            email,
            url,
            config.nightmailBaseUrl,
          ),
        recordDiscord: async (userId, discordId) => {
          await Effect.runPromiseWith(context)(
            sql`UPDATE auth."user" SET discord_id = ${discordId}, updated_at = now() WHERE id = ${userId}`,
            { signal },
          );
        },
        discord: {
          clientId: config.discordClientId,
          clientSecret: Redacted.value(config.discordClientSecret),
        },
      });

      const origins = resolveAuthOrigins(request.url, config.previewMode);

      if (!origins) return Response.json({ error: "Untrusted auth origin." }, { status: 403 });

      const auth = betterAuth({
        ...options,
        baseURL: origins.baseURL,
        trustedOrigins: [...origins.trustedOrigins],
        plugins: [
          oAuthProxy({
            productionURL: PRODUCTION_URL,
            currentURL: origins.currentURL,
          }),
        ],
        logger: { disabled: true },
        secret: Redacted.value(config.secret),
        advanced: {
          trustedProxyHeaders: true,
          useSecureCookies: true,
          database: { validateSchema: false },
        },
        database: kyselyAdapter(db, { type: "postgres" }),
      });

      try {
        return await auth.handler(request);
      } finally {
        await db.destroy();
      }
    },
    catch: (cause) =>
      new AuthHandlerError({
        message: cause instanceof Error ? cause.message : "Auth request failed.",
      }),
  });
});
