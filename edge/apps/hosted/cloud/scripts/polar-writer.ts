import { resolve } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { grantConfig, hold, LegacyReceipt, scopeConfig } from "./polar-writer-scope.ts";
import { transitionWriter } from "./polar-writer-transition.ts";

const legacyControl = Effect.fnUntraced(function* (
  target: "sqlite" | "turso",
  action: "read" | "activate",
  scope: Effect.Success<typeof scopeConfig>,
) {
  const oracles = yield* Config.NonEmptyString("POLAR_CONTROL_ORACLES");
  const control = resolve(oracles, "src/polar-admission-control.ts");

  const output = yield* Effect.tryPromise({
    try: async () => {
      const child = Bun.spawn([process.execPath, control, target, action], {
        stdout: "pipe",
        stderr: "ignore",
      });

      const [status, body] = await Promise.all([child.exited, new Response(child.stdout).text()]);

      if (status !== 0) throw hold("Legacy read failed.");

      return body;
    },
    catch: () =>
      hold(
        "Legacy control returned no confirmed result. Inspect the durable reservation and source before retrying.",
      ),
  });

  const source = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(LegacyReceipt))(
    output,
  ).pipe(Effect.mapError(() => hold("Legacy read returned an invalid ownership receipt.")));

  if (
    source.environment !== scope.environment ||
    source.organizationId !== scope.organizationId ||
    source.generation !== scope.generation ||
    source.readEnd !== scope.readEnd
  )
    return yield* hold("The legacy read differs from the pinned source scope.");

  return source;
});

const command = Effect.gen(function* () {
  const [action, target, ...extra] = process.argv.slice(2);
  const sql = yield* SqlClient.SqlClient;

  if (action === "read" && target === undefined)
    return yield* sql`SELECT mode,revision::text,grant_id,environment,organization_id,candidate_generation FROM billing.polar_writer WHERE singleton`;
  const revision = yield* Config.NonEmptyString("POLAR_WRITER_REVISION");

  if (!/^(0|[1-9][0-9]*)$/u.test(revision) || extra.length)
    return yield* hold("Pin a nonnegative writer revision and supply one action.");

  if (action === "close" && target === undefined) {
    const environment = yield* Config.NonEmptyString("BILLING_POLAR_ENVIRONMENT");
    const organizationId = yield* Config.NonEmptyString("BILLING_POLAR_ORGANIZATION_ID");
    const candidateGeneration = yield* Config.NonEmptyString("POLAR_ROLLBACK_GENERATION");

    return yield* transitionWriter(revision, {
      action,
      environment,
      organizationId,
      candidateGeneration,
    });
  }

  if (
    (action !== "candidate" && action !== "legacy") ||
    (target !== "sqlite" && target !== "turso")
  )
    return yield* hold(
      "Pass read, close, candidate turso or legacy turso. Use sqlite only for disposable sandbox fixtures.",
    );
  const scope = yield* scopeConfig;

  if (target === "sqlite" && scope.environment !== "sandbox")
    return yield* hold("Local legacy inspection requires sandbox scope.");

  const source = legacyControl(target, "read", scope).pipe(
    Effect.mapError(() => hold("Fresh inspection of the pinned legacy source failed.")),
  );

  if (action === "candidate") return yield* transitionWriter(revision, { action, source });
  const pins = yield* grantConfig;
  const reserved = yield* transitionWriter(revision, { action: "reserve", source, pins });
  // This call starts only after PostgreSQL committed. Preserve the grant if the reply is lost.
  const activated = yield* legacyControl(target, "activate", scope);

  if (activated.mode !== "active" || activated.grantId !== pins.grant)
    return yield* hold(
      "The legacy activation has an uncertain outcome. Inspect the reserved grant and source.",
    );

  return reserved;
});

if (import.meta.main) {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const url = yield* Config.Redacted("PG_MIGRATION_URL");

      return yield* command.pipe(
        Effect.provide(PgClient.layer({ url, prepare: false, maxConnections: 1 })),
      );
    }),
  );

  console.log(JSON.stringify(result));
}
