import { kyselyAdapter } from "@better-auth/kysely-adapter";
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
  readonly resendApiKey: Redacted.Redacted<string>;
  readonly resendFromEmail: string;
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
  const resendApiKey = yield* Config.option(Config.Redacted("RESEND_API_KEY"));

  const resendFromEmail = yield* Config.NonEmptyString("RESEND_FROM_EMAIL").pipe(
    Config.withDefault("alerts@notifications.junkyardindex.com"),
  );

  if (Option.isNone(discordClientId) || Option.isNone(discordClientSecret))
    return Option.none<LiveAuthConfig>();

  return Option.some<LiveAuthConfig>({
    previewMode: !productionWrites && previewWrites,
    secret,
    discordClientId: discordClientId.value,
    discordClientSecret: discordClientSecret.value,
    resendApiKey: Option.getOrElse(resendApiKey, () => Redacted.make("")),
    resendFromEmail,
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

async function sendPasswordResetEmail(
  apiKey: string,
  fromEmail: string,
  toEmail: string,
  resetUrl: string,
) {
  if (!apiKey) return;

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: "Bearer " + apiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: "Junkyard Index <" + fromEmail + ">",
      to: [toEmail],
      subject: "Reset your password",
      text: "Reset your Junkyard Index password using this link:\n\n" + resetUrl,
      html:
        '<p>Reset your Junkyard Index password:</p><p><a href="' +
        resetUrl.replaceAll('"', "&quot;") +
        '">Reset Password</a></p>',
    }),
  });

  if (!response.ok) throw new Error("Password reset email delivery failed.");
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
            Redacted.value(config.resendApiKey),
            config.resendFromEmail,
            email,
            url,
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
