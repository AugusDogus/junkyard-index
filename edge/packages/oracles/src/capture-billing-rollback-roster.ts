import { Database } from "bun:sqlite";
import { link, mkdtemp, rm, chmod } from "node:fs/promises";
import { join, dirname } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { failed, protectDatabase } from "./auth-transfer/snapshot.ts";
import { backupDigest } from "./billing-transfer/frozen-file.ts";
import { digest } from "./alert-transfer/layout.ts";

const capture = Effect.fnUntraced(function* (path: string) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE auth."user",billing.operation_generation IN SHARE MODE`;
      const base = yield* sql`SELECT 1 FROM billing.operation_generation WHERE singleton`;

      if (base.length !== 1)
        return yield* failed("No armed billing generation. Preserve both copies.");

      const owners = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ id: Schema.NonEmptyString })),
      )(yield* sql`SELECT id FROM auth."user" ORDER BY id COLLATE "C"`);

      yield* Effect.tryPromise({
        try: async () => {
          const temporary = await mkdtemp(join(dirname(path), ".rollback-roster-"));

          try {
            const file = join(temporary, "roster.sqlite");
            {
              using db = new Database(file, { create: true });
              db.exec("CREATE TABLE user(id TEXT PRIMARY KEY NOT NULL)");
              const insert = db.prepare("INSERT INTO user(id) VALUES(?)");
              db.transaction(() => {
                for (const owner of owners) insert.run(owner.id);
              })();
            }

            await chmod(file, 0o600);
            await link(file, path);
          } finally {
            await rm(temporary, { recursive: true, force: true });
          }
        },
        catch: () =>
          failed(
            "Could not publish the private rollback roster. Choose a new filename in a private directory.",
          ),
      });

      return {
        owners: owners.length,
        authIdsSha256: digest(JSON.stringify(owners.map(({ id }) => id))),
        sourceBackupSha256: yield* backupDigest(path),
      };
    }),
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const [path] = process.argv.slice(2);

    if (!path)
      return yield* failed(
        "Pass a new private SQLite rollback roster path while all writers are fenced.",
      );

    const result = yield* capture(path).pipe(
      Effect.provide(
        PgClient.layer({
          url: yield* Config.Redacted("PG_MIGRATION_URL"),
          maxConnections: 1,
          prepare: false,
        }),
      ),
      protectDatabase("Rollback roster capture failed. Recheck migration 28 and writer ownership."),
    );

    console.log(JSON.stringify(result));
  }),
);
