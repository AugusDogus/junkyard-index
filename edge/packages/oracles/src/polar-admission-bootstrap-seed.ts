import { Effect, Schema } from "effect";
import { digest } from "./alert-transfer/layout.ts";
import { failed, safely } from "./auth-transfer/snapshot.ts";
import { openSqlite, sqlRows } from "./auth-transfer/sqlite.ts";
import { readOperations } from "./billing-transfer/capture.ts";
import { operationRow, readPolarFence } from "./billing-transfer/checkout-fence.ts";
import { insertRecord, legacyImage } from "./polar-transfer/legacy.ts";
import { Hash, recordOf, summary, type RecordImage } from "./polar-transfer/model.ts";
import { utc6, validateImage } from "./polar-transfer/validate.ts";

const id = Schema.NonEmptyString;

const bindings = Schema.Struct({
  receiptSha256: Hash,
  body: Schema.Struct({
    catalog: Schema.Array(Schema.Struct({ productId: id, tier: id })),
    accounts: Schema.Array(
      Schema.Struct({ externalId: id, customerId: Schema.NullOr(id), tier: id }),
    ),
    subscriptions: Schema.Array(
      Schema.Struct({ id, externalId: Schema.NullOr(id), customerId: id, productId: id }),
    ),
  }),
});

export const prepareSeed = Effect.fnUntraced(function* (receiptFile: string, backup: string) {
  const seed = yield* Effect.tryPromise({
    try: async () =>
      Schema.decodeUnknownSync(Schema.fromJsonString(bindings))(await Bun.file(receiptFile).text()),
    catch: () => failed("Cannot decode the verified Polar identity bindings."),
  });

  const judge = yield* readPolarFence(
    seed.body.accounts.map((a) => a.externalId),
    backup,
    receiptFile,
  );

  if (judge.receiptSha256 !== seed.receiptSha256)
    return yield* failed("The identity bindings differ from the canonical fenced Polar receipt.");

  return { judge, body: seed.body };
});

export function installSeed(path: string, seed: Effect.Success<ReturnType<typeof prepareSeed>>) {
  return safely(() => {
    using file = openSqlite({ path, mode: "rw" });
    const { db } = file;
    db.pragma("foreign_keys = ON");

    return db
      .transaction(() => {
        if (legacyImage(db).length)
          throw failed(
            "An admission ledger already exists. Preserve its receipts and use the handoff workflow.",
          );
        const owners = sqlRows(db, 'SELECT id AS row FROM "user" ORDER BY id COLLATE BINARY');

        if (digest(JSON.stringify(owners)) !== seed.judge.owners)
          throw failed("The frozen account roster differs from the verified Polar census.");

        for (const row of readOperations(db)) {
          const [, state, , expires] = operationRow(row);

          if (state === "checkout_open" && expires > Date.parse(seed.judge.readStartedAt))
            throw failed(
              "A checkout was still open during the Polar census. Keep both stacks fenced.",
            );
        }

        const expected: RecordImage[] = [];

        function insert(record: RecordImage) {
          insertRecord(db, record);
          expected.push(record);
        }

        for (const p of seed.body.catalog)
          insert(recordOf("polar_admission_product", { product_id: p.productId, tier: p.tier }));

        for (const a of seed.body.accounts)
          insert(
            recordOf("polar_admission_customer", {
              user_id: a.externalId,
              customer_id: a.customerId,
              tier: a.tier,
              state_at: null,
              state_products: null,
            }),
          );

        for (const s of seed.body.subscriptions)
          insert(
            recordOf("polar_admission_subscription", {
              subscription_id: s.id,
              user_id: s.externalId,
              customer_id: s.customerId,
              product_id: s.productId,
              checkout_id: null,
            }),
          );
        insert(
          recordOf("polar_admission_generation", {
            singleton: 1,
            generation: seed.judge.receiptSha256,
            environment: seed.judge.environment,
            organization_id: seed.judge.organizationId,
            read_end: utc6(seed.judge.readCompletedAt),
            mode: "fenced",
            grant_id: null,
          }),
        );
        const image = legacyImage(db);
        validateImage(image);
        const actual = summary(image);

        if (actual.digest !== summary(expected).digest)
          throw failed("Seeded rows differ from the verified Polar identity bindings.");

        return {
          generation: seed.judge.receiptSha256,
          readEnd: utc6(seed.judge.readCompletedAt),
          ledgerSha256: actual.digest,
          tables: actual.tables,
        };
      })
      .immediate();
  }, "Installing the fenced ledger failed. Verify the expanded schema and preserved frozen source.");
}
