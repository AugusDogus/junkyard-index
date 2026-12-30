import { PgliteClient } from "@effect/sql-pglite";
import { kyselyAdapter } from "@better-auth/kysely-adapter";
import type { BetterAuthOptions } from "better-auth";
import type { Where } from "better-auth/adapters";
import { afterAll, expect, test } from "bun:test";
import { Effect, ManagedRuntime } from "effect";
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
import { createAuth } from "../migrations/auth.ts";
import { authAdapter, type RunAuthQuery } from "./auth-adapter.ts";
import { credentialOptions } from "./credential-options.ts";

const db = ManagedRuntime.make(PgliteClient.layer({}));

afterAll(() => db.dispose());

const run: RunAuthQuery = <T>(text: string, values: readonly unknown[]) =>
  db.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<T & object>(text, values)));

/** The adapter this one replaced, as sign-in used it. */
function kysely() {
  const executeQuery = async <R>(query: CompiledQuery) => ({
    rows: [...(await run<R>(query.sql, query.parameters))],
  });

  const connection: DatabaseConnection = {
    executeQuery,
    async *streamQuery<R>(query: CompiledQuery) {
      yield await executeQuery<R>(query);
    },
  };

  class Driver extends DummyDriver {
    override async acquireConnection() {
      return connection;
    }
  }

  return new Kysely<unknown>({
    dialect: {
      createDriver: () => new Driver(),
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }).withSchema("auth");
}

const options: BetterAuthOptions = {
  ...credentialOptions({
    sendReset: async () => {},
    recordDiscord: async () => {},
    discord: { clientId: "id", clientSecret: "secret" },
  }),
  logger: { disabled: true },
  advanced: { database: { validateSchema: false } },
};

const at = (minute: number) => new Date(Date.UTC(2026, 11, 30, 10, minute));

const user = (n: number) => ({
  id: `user-${n}`,
  name: n === 3 ? `O"Neil; DROP` : `Name ${n}`,
  email: `person${n}@Example.test`,
  emailVerified: n % 2 === 0,
  image: n === 1 ? null : `https://image.example/${n}`,
  createdAt: at(n),
  updatedAt: at(n),
});

const everyUser = [1, 2, 3, 4, 5].map(user);

const searches: readonly (readonly Where[])[] = [
  [{ field: "id", value: "user-1" }],
  [{ field: "email", value: "PERSON2@example.TEST", mode: "insensitive" }],
  [{ field: "email", value: "PERSON2@example.TEST" }],
  [{ field: "image", value: null }],
  [{ field: "image", operator: "ne", value: null }],
  [{ field: "id", operator: "ne", value: "user-2" }],
  [{ field: "id", operator: "in", value: ["user-1", "user-4"] }],
  [{ field: "id", operator: "not_in", value: ["user-1", "user-4"] }],
  [{ field: "email", operator: "in", value: ["PERSON5@EXAMPLE.TEST"], mode: "insensitive" }],
  [{ field: "email", operator: "contains", value: "son3" }],
  [{ field: "email", operator: "contains", value: "SON3", mode: "insensitive" }],
  [{ field: "name", operator: "starts_with", value: "Name" }],
  [{ field: "name", operator: "ends_with", value: "DROP" }],
  [{ field: "createdAt", operator: "gt", value: at(2) }],
  [{ field: "createdAt", operator: "gte", value: at(2) }],
  [{ field: "createdAt", operator: "lt", value: at(2) }],
  [{ field: "createdAt", operator: "lte", value: at(2) }],
  [{ field: "emailVerified", value: true }],
  [
    { field: "emailVerified", value: false },
    { field: "id", value: "user-1", connector: "OR" },
    { field: "id", value: "user-3", connector: "OR" },
  ],
];

const adapters = { before: kyselyAdapter(kysely(), { type: "postgres" }), now: authAdapter(run) };

const rows = (table: string) => run<{ id: string }>(`SELECT * FROM auth.${table} ORDER BY id`, []);

/** What one adapter answers to every kind of request, and what it leaves in the database. */
async function answers(create: (typeof adapters)[keyof typeof adapters]) {
  await run(`TRUNCATE auth."user" CASCADE`, []);
  await run(`TRUNCATE auth.verification`, []);
  const adapter = create(options);
  const seen: unknown[] = [];

  for (const data of everyUser)
    seen.push(await adapter.create({ model: "user", data, forceAllowId: true }));

  for (const where of searches) {
    const model = "user";
    seen.push(
      await adapter.findMany({
        model,
        where: [...where],
        sortBy: { field: "id", direction: "asc" },
      }),
      await adapter.count({ model, where: [...where] }),
    );
  }

  seen.push(
    await adapter.findOne({ model: "user", where: [{ field: "id", value: "user-3" }] }),
    await adapter.findOne({
      model: "user",
      where: [{ field: "id", value: "user-3" }],
      select: ["email", "emailVerified"],
    }),
    await adapter.findOne({ model: "user", where: [{ field: "id", value: "nobody" }] }),
    await adapter.findMany({
      model: "user",
      sortBy: { field: "createdAt", direction: "desc" },
      limit: 2,
      offset: 1,
    }),
    await adapter.count({ model: "user" }),
    await adapter.update({
      model: "user",
      where: [{ field: "id", value: "user-2" }],
      update: { name: "Renamed", image: null, updatedAt: at(9) },
    }),
    await adapter.update({
      model: "user",
      where: [{ field: "id", value: "nobody" }],
      update: { name: "Renamed" },
    }),
  );

  for (const [n, identifier] of ["reset", "reset", "other", "old"].entries())
    seen.push(
      await adapter.create({
        model: "verification",
        data: {
          id: `verification-${n}`,
          identifier,
          value: String(n),
          expiresAt: at(n),
          createdAt: at(0),
          updatedAt: at(0),
        },
        forceAllowId: true,
      }),
    );

  const consume = [{ field: "identifier", value: "other" }];
  seen.push(
    await adapter.consumeOne({ model: "verification", where: consume }),
    await adapter.consumeOne({ model: "verification", where: consume }),
  );
  await adapter.delete({
    model: "verification",
    where: [{ field: "id", value: "verification-3" }],
  });
  seen.push(await rows("verification"), await rows(`"user"`));

  return seen;
}

test("it answers and stores exactly what the Kysely adapter did", async () => {
  await db.runPromise(createAuth);
  const before = await answers(adapters.before);
  expect(before.length).toBeGreaterThan(50);
  expect(await answers(adapters.now)).toEqual(before);
});

test("it counts the rows it changes, and hands a single-use row to one caller only", async () => {
  const adapter = adapters.now(options);
  await answers(adapters.now);
  const model = "verification";
  const where = [{ field: "identifier", value: "reset" }];

  expect(await adapter.updateMany({ model, where, update: { value: "same" } })).toBe(2);

  const taken = await Promise.all([1, 2, 3].map(() => adapter.consumeOne({ model, where })));
  expect(taken.filter((row) => row !== null)).toHaveLength(2);
  expect(await rows("verification")).toEqual([]);

  const verified = [{ field: "emailVerified", value: true }];
  expect(await adapter.deleteMany({ model: "user", where: verified })).toBe(2);
  expect(await adapter.count({ model: "user" })).toBe(3);
});
