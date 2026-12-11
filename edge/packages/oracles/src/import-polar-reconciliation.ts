import { verifyConfiguredCatalog } from "./polar-reconcile-catalog.ts";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { SqlClient } from "effect/sql";
import {
  decodePolarReceipt,
  digest,
  invalid,
  type PolarReceipt,
} from "./polar-reconcile-receipt.ts";

const install = Effect.fnUntraced(function* (r: PolarReceipt) {
  const sql = yield* SqlClient.SqlClient;
  const { body } = r;
  yield* verifyConfiguredCatalog(body.catalog);
  const expectedOrganization = yield* Config.NonEmptyString("POLAR_HANDOFF_ORGANIZATION_ID");

  if (expectedOrganization !== body.organizationId)
    return yield* invalid("The Polar receipt belongs to another organization.");

  if (r.mode !== "fenced")
    return yield* invalid(
      "A live observation cannot seed billing. Capture from the fenced account backup.",
    );
  yield* sql`LOCK TABLE auth."user" IN SHARE MODE`;
  yield* sql`LOCK TABLE billing.polar_generation,billing.polar_product,billing.polar_customer,billing.polar_subscription,
    billing.polar_delivery,billing.polar_effect,billing.polar_unbound_customer IN EXCLUSIVE MODE`;
  const users = yield* sql<{ id: string }>`SELECT id FROM auth."user" ORDER BY id COLLATE "C"`;

  if (digest(JSON.stringify(users.map((u) => u.id))) !== body.authIdsSha256)
    return yield* invalid("Postgres Better Auth IDs differ from the private Polar census.");

  if (body.environment === "production") {
    const armed =
      yield* sql`SELECT 1 FROM auth_transfer.baseline u JOIN alerts.transfer_generation a ON a.auth_generation=u.generation
      JOIN billing.operation_generation b ON b.auth_generation=u.generation WHERE b.source_backup_sha256=${r.sourceBackupSha256} AND u.singleton AND a.singleton AND b.singleton FOR SHARE OF a,b,u`;

    const changes =
      yield* sql`SELECT 1 FROM auth_transfer.event UNION ALL SELECT 1 FROM billing.operation_event UNION ALL SELECT 1 FROM alerts.transfer_event LIMIT 1`;

    if (changes.length)
      return yield* invalid(
        "Account, alert or checkout writers advanced after the source copy. Reconcile again under the same fence.",
      );

    if (armed.length !== 1)
      return yield* invalid(
        "Import matching auth, alert and billing-operation generations before the production reconciliation.",
      );
  }

  const [prior] = yield* sql<{
    receipt_digest: string;
  }>`SELECT receipt_digest FROM billing.polar_generation`;

  if (prior && prior.receipt_digest !== r.receiptSha256)
    return yield* invalid(
      "The installed Polar generation differs. Preserve the existing copy for reconciliation.",
    );

  if (!prior) {
    const existing =
      yield* sql`SELECT 1 FROM billing.polar_product UNION ALL SELECT 1 FROM billing.polar_customer
      UNION ALL SELECT 1 FROM billing.polar_unbound_customer UNION ALL SELECT 1 FROM billing.polar_subscription UNION ALL SELECT 1 FROM billing.polar_delivery LIMIT 1`;

    if (existing.length)
      return yield* invalid("Destination has billing data without its capture generation.");
    yield* sql`INSERT INTO billing.polar_product SELECT "productId", tier FROM jsonb_to_recordset(${JSON.stringify(body.catalog)}::jsonb) AS p("productId" text,tier text)`;
    yield* sql`INSERT INTO billing.polar_customer(user_id,customer_id,tier) SELECT "externalId","customerId",tier
      FROM jsonb_to_recordset(${JSON.stringify(body.accounts)}::jsonb) AS a("externalId" text,"customerId" text,tier text)`;
    yield* sql`INSERT INTO billing.polar_unbound_customer SELECT "customerId","deletedAt"
      FROM jsonb_to_recordset(${JSON.stringify(body.unboundCustomers)}::jsonb) AS t("customerId" text,"deletedAt" text)`;
    yield* sql`INSERT INTO billing.polar_subscription SELECT id,"externalId","customerId","productId",status,active
      FROM jsonb_to_recordset(${JSON.stringify(body.subscriptions)}::jsonb) AS s(id text,"externalId" text,"customerId" text,"productId" text,status text,active boolean)`;
    yield* sql`INSERT INTO billing.polar_generation VALUES(true,${body.environment},${body.organizationId},${r.receiptSha256},${r.readStartedAt},${r.readCompletedAt})`;
  }

  const deliveries = yield* sql`SELECT 1 FROM billing.polar_delivery LIMIT 1`;

  if (deliveries.length)
    return yield* invalid(
      "This generation has processed deliveries. Compare the event ledger before attempting another seed.",
    );

  const catalog =
    yield* sql`SELECT product_id AS "productId",tier FROM billing.polar_product ORDER BY product_id COLLATE "C"`;

  const accounts =
    yield* sql`SELECT user_id AS "externalId", customer_id AS "customerId", tier FROM billing.polar_customer ORDER BY user_id COLLATE "C"`;

  const subs =
    yield* sql`SELECT subscription_id AS id,customer_id AS "customerId",user_id AS "externalId",
    product_id AS "productId",baseline_status AS status,baseline_active AS active FROM billing.polar_subscription ORDER BY subscription_id COLLATE "C"`;

  const scope =
    yield* sql`SELECT 1 FROM billing.polar_generation WHERE environment=${body.environment} AND organization_id=${body.organizationId}
    AND read_start=${r.readStartedAt}::timestamptz AND read_end=${r.readCompletedAt}::timestamptz`;

  const unboundCustomers =
    yield* sql`SELECT customer_id AS "customerId",deleted_at AS "deletedAt" FROM billing.polar_unbound_customer ORDER BY customer_id COLLATE "C"`;

  const readback = { ...body, catalog, accounts, subscriptions: subs, unboundCustomers };

  if (scope.length !== 1 || digest(JSON.stringify(readback)) !== r.sha256)
    return yield* invalid("Polar baseline readback differs from the checked receipt.");

  return {
    accounts: accounts.length,
    subscriptions: subs.length,
    products: catalog.length,
    sha256: r.sha256,
  };
});

export const importPolarReceipt = (text: string) =>
  Effect.gen(function* () {
    const receipt = yield* decodePolarReceipt(text);
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(install(receipt));
  });

if (import.meta.main) {
  const file = process.argv[2];

  if (!file) throw new Error("Pass the private fenced Polar receipt file.");
  const contents = await Bun.file(file).text();
  await Effect.runPromise(
    Effect.gen(function* () {
      const url = yield* Config.Redacted("PG_MIGRATION_URL");

      const summary = yield* importPolarReceipt(contents).pipe(
        Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      );

      yield* Effect.logInfo("Verified Polar entitlement baseline", summary);
    }),
  );
}
