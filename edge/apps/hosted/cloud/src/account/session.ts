import { BetterAuthApiError, isAPIErrorLike } from "@alchemy.run/better-auth/Errors";
import { betterAuth } from "better-auth/minimal";
import { Effect, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { authAdapter, type RunAuthQuery } from "./auth-adapter.ts";

class SessionUnavailable extends Schema.TaggedError<SessionUnavailable>()("SessionUnavailable", {
  message: Schema.String,
}) {}

export const sessionIdentity = Effect.fnUntraced(function* (
  cookie: string,
  secret: Redacted.Redacted<string>,
) {
  const sql = yield* SqlClient.SqlClient;

  // Every signed-in request runs this. It is one session read and one user read, and
  // run refuses anything but SELECT, so a transaction would only add round trips.
  const context = yield* Effect.context<never>();

  return yield* Effect.tryPromise({
    try: async (signal) => {
      const run: RunAuthQuery = async <T>(text: string, values: readonly unknown[]) => {
        if (!text.startsWith("SELECT "))
          throw new SessionUnavailable({
            message: "Session lookup attempted a non-read query.",
          });

        return Effect.runPromiseWith(context)(sql.unsafe<T & object>(text, values), { signal });
      };

      const auth = betterAuth({
        baseURL: "https://junkyardindex.com",
        logger: { disabled: true },
        secret: Redacted.value(secret),
        advanced: { useSecureCookies: true, database: { validateSchema: false } },
        database: authAdapter(run),
        user: {
          fields: {
            emailVerified: "email_verified",
            createdAt: "created_at",
            updatedAt: "updated_at",
          },
        },
        session: {
          deferSessionRefresh: true,
          fields: {
            expiresAt: "expires_at",
            createdAt: "created_at",
            updatedAt: "updated_at",
            ipAddress: "ip_address",
            userAgent: "user_agent",
            userId: "user_id",
          },
        },
      });

      const session = await auth.api.getSession({
        headers: new Headers({ cookie }),
        query: { disableCookieCache: true, disableRefresh: true },
      });

      return session ? { id: session.user.id, email: session.user.email } : null;
    },
    catch: (error) =>
      isAPIErrorLike(error)
        ? BetterAuthApiError.fromAPIError(error)
        : new SessionUnavailable({
            message: "Could not verify the account session. Check the parallel auth database.",
          }),
  });
});

export const accountSession = (cookie: string, secret: Redacted.Redacted<string>) =>
  sessionIdentity(cookie, secret).pipe(Effect.map((user) => user?.id ?? null));
