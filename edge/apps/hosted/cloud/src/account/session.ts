import { BetterAuthApiError, isAPIErrorLike } from "@alchemy.run/better-auth/Errors";
import { kyselyAdapter } from "@better-auth/kysely-adapter";
import { betterAuth } from "better-auth/minimal";
import { Effect, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  type CompiledQuery,
  type DatabaseConnection,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  SelectQueryNode,
} from "kysely";

class SessionUnavailable extends Schema.TaggedError<SessionUnavailable>()("SessionUnavailable", {
  message: Schema.String,
}) {}

// Kysely compiles Better Auth's model queries; each read uses the request's
// Effect SQL transaction. The read-only transaction also covers the user join.
function sessionDatabase(connection: DatabaseConnection) {
  class SessionDriver extends DummyDriver {
    override async acquireConnection() {
      return connection;
    }
  }

  return new Kysely<unknown>({
    dialect: {
      createDriver: () => new SessionDriver(),
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }).withSchema("auth");
}

export const sessionIdentity = Effect.fnUntraced(function* (
  cookie: string,
  secret: Redacted.Redacted<string>,
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
      const context = yield* Effect.context<never>();

      return yield* Effect.tryPromise({
        try: async (signal) => {
          const executeQuery = async <R>(query: CompiledQuery) => {
            if (!SelectQueryNode.is(query.query))
              throw new SessionUnavailable({
                message: "Session lookup attempted a non-read query.",
              });

            const rows = await Effect.runPromiseWith(context)(
              sql.unsafe<R & object>(query.sql, query.parameters),
              { signal },
            );

            return { rows: [...rows] };
          };

          const db = sessionDatabase({
            executeQuery,
            async *streamQuery<R>(query: CompiledQuery) {
              yield await executeQuery<R>(query);
            },
          });

          const auth = betterAuth({
            baseURL: "https://junkyardindex.com",
            logger: { disabled: true },
            secret: Redacted.value(secret),
            advanced: { useSecureCookies: true, database: { validateSchema: false } },
            database: kyselyAdapter(db, { type: "postgres" }),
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

          try {
            const session = await auth.api.getSession({
              headers: new Headers({ cookie }),
              query: { disableCookieCache: true, disableRefresh: true },
            });

            return session ? { id: session.user.id, email: session.user.email } : null;
          } finally {
            await db.destroy();
          }
        },
        catch: (error) =>
          isAPIErrorLike(error)
            ? BetterAuthApiError.fromAPIError(error)
            : new SessionUnavailable({
                message: "Could not verify the account session. Check the parallel auth database.",
              }),
      });
    }),
  );
});

export const accountSession = (cookie: string, secret: Redacted.Redacted<string>) =>
  sessionIdentity(cookie, secret).pipe(Effect.map((user) => user?.id ?? null));
