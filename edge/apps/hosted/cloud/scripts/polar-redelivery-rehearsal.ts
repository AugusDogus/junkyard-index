import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, createHash } from "node:crypto";
import { verifySettlements } from "./polar-settlement-rehearsal.ts";
import { createPolarAdmission } from "../src/migrations/polar-admission.ts";
import { userInfo } from "node:os";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../src/migrations/auth.ts";
import { createBillingHandoff } from "../src/migrations/billing-handoff.ts";

const generation = "b1".repeat(32);
const customer = "fixture-customer";
const owner = "fixture-owner";
const org = "fixture-org";
const key = "3a".repeat(32);
const candidateKey = "5c".repeat(32);
const signer = "fixture-webhook-key";
const timestamp = "2026-11-30T12:00:00.123456Z";

const state = (at: string, products: string[]) => ({
  type: "customer.state_changed",
  timestamp: at,
  data: {
    id: customer,
    organization_id: org,
    external_id: owner,
    active_subscriptions: products.map((product_id) => ({ product_id })),
  },
});

const creation = (id: string, checkoutId: string) => ({
  type: "subscription.created",
  timestamp,
  data: {
    id,
    customer_id: customer,
    product_id: "full",
    checkout_id: checkoutId,
    customer: { id: customer, organization_id: org, external_id: owner },
    product: { id: "full", organization_id: org },
  },
});

type Payload = ReturnType<typeof state | typeof creation>;

const digest = (payload: Payload) =>
  createHash("sha256").update(JSON.stringify(payload)).digest("hex");

const proof = (
  source: "legacy-completed" | "candidate-settled",
  id: string,
  checksum: string,
  kinds: readonly string[],
  options: {
    organization?: string;
    generation?: string;
    disabled?: boolean;
    evidence?: string;
  } = {},
) => {
  const effects = [...kinds].sort().map((kind) => ({
    kind,
    disposition: options.disabled && kind === "conversion" ? "disabled" : "confirmed",
    evidenceSha256: options.evidence ?? "da".repeat(32),
  }));

  const mac = createHmac(
    "sha256",
    Buffer.from(source === "legacy-completed" ? key : candidateKey, "hex"),
  )
    .update(
      JSON.stringify([
        "junkyard-index/polar-completion/v1",
        source,
        options.generation ?? generation,
        options.organization ?? org,
        id,
        checksum,
        effects.map((e) => [e.kind, e.disposition, e.evidenceSha256]),
      ]),
    )
    .digest("hex");

  return {
    version: 1,
    source,
    generation: options.generation ?? generation,
    organizationId: options.organization ?? org,
    deliveryId: id,
    digest: checksum,
    effects,
    mac,
  };
};

const checked = Effect.fnUntraced(function* (socket: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* createAuth;
  yield* createBillingHandoff;
  yield* createPolarAdmission;
  yield* sql`INSERT INTO auth."user"(id,name,email) VALUES (${owner},'fixture','fixture@example.invalid')`;
  yield* sql`INSERT INTO billing.polar_generation(singleton,environment,organization_id,receipt_digest,read_start,read_end) VALUES(true,'production',${org},${generation},'2026-11-30T10:00:00Z','2026-11-30T10:00:10Z')`;
  yield* sql`INSERT INTO billing.polar_product VALUES('full','full'),('lite','lite')`;
  yield* sql`INSERT INTO billing.polar_customer VALUES(${owner},${customer},'full',${timestamp},'["full"]')`;
  yield* sql`INSERT INTO billing.polar_subscription(subscription_id,user_id,customer_id,product_id) VALUES('subscription',${owner},${customer},'full')`;
  const created = creation("subscription", "checkout");

  const original = {
    deliveryId: "original",
    digest: digest(created),
    type: created.type,
    organizationId: org,
    customerId: customer,
    externalId: owner,
    subscriptionId: "subscription",
    checkoutId: "checkout",
    occurredAt: timestamp,
    productId: "full",
  };

  yield* sql`INSERT INTO billing.polar_delivery(delivery_id,digest,event,outcome) VALUES('original',${digest(created)},${JSON.stringify(original)}::jsonb,'applied')`;

  const subscriptionKinds = ["checkout_completion", "conversion", "subscription_created"];

  for (const kind of subscriptionKinds)
    yield* sql`INSERT INTO billing.polar_effect VALUES ('original',${kind})`;
  yield* sql`CREATE ROLE receipt_reader LOGIN`;
  yield* sql`ALTER ROLE receipt_reader SET default_transaction_read_only=on`;
  yield* sql`GRANT USAGE ON SCHEMA billing TO receipt_reader`;
  yield* sql`GRANT SELECT ON ALL TABLES IN SCHEMA billing TO receipt_reader`;

  const directory = socket;
  const intake = new URL("./polar-redelivery.ts", import.meta.url).pathname;

  const run = async (
    id: string,
    body: Payload,
    claim?: ReturnType<typeof proof>,
    expectedGeneration = generation,
  ) => {
    const raw = JSON.stringify(body);
    const seconds = Math.floor(Date.now() / 1000);

    const signature = createHmac("sha256", signer)
      .update(`${id}.${seconds}.${raw}`)
      .digest("base64");

    const path = directory + "/delivery.json";
    const witness = directory + "/proof.json";
    await Bun.write(
      path,
      JSON.stringify({
        headers: {
          "webhook-id": id,
          "webhook-timestamp": String(seconds),
          "webhook-signature": "v1," + signature,
        },
        bodyBase64: Buffer.from(raw).toString("base64"),
      }),
    );

    if (claim) await Bun.write(witness, JSON.stringify(claim));

    const exec = spawnSync(process.execPath, [intake, path, ...(claim ? [witness] : [])], {
      encoding: "utf8",
      env: {
        ...process.env,
        POLAR_ROLLBACK_GENERATION: expectedGeneration,
        POLAR_FENCED_REPLAY_SIGNER: signer,
        POLAR_LEGACY_COMPLETION_HMAC_KEY: key,
        POLAR_CANDIDATE_SETTLEMENT_HMAC_KEY: candidateKey,
        POLAR_REDELIVERY_READ_URL: "postgresql://receipt_reader@localhost/postgres?host=" + socket,
      },
    });

    const result = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          decision: Schema.Literals(["hold", "new", "suppress"]),
          reason: Schema.String,
        }),
      ),
    )(exec.stdout.trim());

    assert.equal(exec.status, result.decision === "hold" ? 2 : 0);

    return result;
  };

  const old = state("2026-11-29T00:00:00Z", []);

  const source = proof("legacy-completed", "old", digest(old), [
    "disable_alerts",
    "subscription_state_changed",
  ]);

  const settled = proof("candidate-settled", "original", digest(created), subscriptionKinds);

  assert.deepEqual(
    yield* Effect.promise(() => run("unrecognized", created, undefined, "bb".repeat(32))),
    { decision: "hold", reason: "production-generation-mismatch" },
  );

  const cases = [
    ["old", old, undefined, "hold", "historical-effect-receipt-required"],
    ["old", old, source, "suppress", "legacy-completed"],
    ["different-old", old, source, "hold", "completion-receipt-mismatch"],
    ["original", created, undefined, "hold", "candidate-effects-unsettled"],
    ["original", created, settled, "suppress", "candidate-settled"],
    ["fresh-id", created, undefined, "hold", "candidate-effects-unsettled"],
    ["fresh-id", created, settled, "suppress", "candidate-settled"],
    ["original", old, undefined, "hold", "delivery-id-collision"],
    [
      "fresh-id",
      creation("subscription", "wrong"),
      settled,
      "hold",
      "conflicting-business-receipt",
    ],
    ["equal-different", state(timestamp, []), undefined, "hold", "conflicting-state-clock"],
    [
      "older",
      state("2026-11-30T12:00:00.123455Z", []),
      undefined,
      "hold",
      "historical-effect-receipt-required",
    ],
    [
      "new-state",
      state("2026-11-30T12:00:00.123457Z", ["full"]),
      undefined,
      "new",
      "legacy-atomic-claim-required",
    ],
    [
      "unknown-product",
      state("2026-11-30T12:03:00Z", ["wrong"]),
      undefined,
      "hold",
      "unknown-product",
    ],
  ] as const;

  for (const [id, payload, completion, decision, reason] of cases) {
    const result = yield* Effect.promise(() => run(id, payload, completion));
    assert.deepEqual(result, { decision, reason });
  }

  assert.deepEqual(
    yield* sql`SELECT (SELECT count(*)::int FROM billing.polar_delivery) AS deliveries,(SELECT count(*)::int FROM billing.polar_effect) AS effects`,
    [{ deliveries: 1, effects: 3 }],
  );
  const archivedState = state("2026-11-30T12:00:00.123455Z", ["lite", "lite"]);
  yield* verifySettlements({
    socket,
    candidateKey,
    generation,
    raw: JSON.stringify(created),
    fixture: (kinds, options) =>
      proof("candidate-settled", "original", digest(created), kinds, options),
    legacy: proof("legacy-completed", "original", digest(created), subscriptionKinds),
    optionsFor: (id, checksum, kinds) => proof("candidate-settled", id, checksum, kinds),
    allKinds: subscriptionKinds,
    state: {
      raw: JSON.stringify(archivedState),
      event: {
        type: archivedState.type,
        customerId: customer,
        externalId: owner,
        organizationId: org,
        occurredAt: archivedState.timestamp,
        productIds: ["lite", "lite"],
      },
      redeliver: () => run("state-alias", archivedState),
    },
    redeliver: (claim) => run("fresh-id", created, claim),
  });
  yield* Effect.logInfo(
    "Verified rollback admission through the signed CLI with a SELECT-only Postgres role.",
    { cases: cases.length + 1 },
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const socket = yield* Config.String("TEST_PG_SOCKET").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[A-Za-z0-9]+$/u)),
        ),
      ),
    );

    yield* checked(socket).pipe(
      Effect.provide(
        PgClient.layer({
          path: socket + "/.s.PGSQL.5432",
          database: "postgres",
          username: userInfo().username,
          maxConnections: 1,
          prepare: false,
        }),
      ),
    );
  }),
);
