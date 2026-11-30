import { createClient } from "@libsql/client";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admitPolarEvent,
  type PolarEvent,
  type PolarScope,
} from "./polar-admission";
import { evidenceHash, polarTime } from "./polar-admission-event";
import { claimPolarEffect, finishPolarEffect } from "./polar-admission-outbox";
import {
  completeBillingOperationClaim,
  claimCheckoutBillingOperation,
} from "../billing-operation";

const scope: PolarScope = {
  generation: "handoff-A",
  environment: "sandbox",
  organizationId: "org",
};
const at = "2026-01-01T00:00:10.123456Z";
const base = {
  deliveryId: "d1",
  digest: "a".repeat(64),
  occurredAt: at,
  organizationId: "org",
  customerId: "customer1",
  externalId: "u1",
};
const created: PolarEvent = {
  ...base,
  type: "subscription.created",
  subscriptionId: "sub1",
  productId: "full-month",
  checkoutId: "checkout1",
};
const state = (productIds: string[], d: string, time = at): PolarEvent => ({
  ...base,
  type: "customer.state_changed",
  productIds,
  deliveryId: d,
  digest: evidenceHash(d),
  occurredAt: time,
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "polar-admission-"));
  const url = "file:" + join(dir, "source.sqlite");
  const client = createClient({ url });
  await client.executeMultiple(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE user(id text primary key);
    CREATE TABLE billing_operation(user_id text primary key references user(id) on delete cascade,state text not null,token text,expires_at integer not null);
    CREATE TABLE saved_search(id text primary key,user_id text not null,email_alerts_enabled integer,discord_alerts_enabled integer,email_config_version integer,discord_config_version integer,updated_at integer);
    CREATE TABLE search_notification_intent(id text primary key,user_id text not null,status text,attempts integer,delivered_at integer,cancelled_at integer,claim_token text,last_error text);
    INSERT INTO user VALUES ('u1'),('u2');
    INSERT INTO saved_search VALUES ('s','u1',1,1,2,5,0);
    INSERT INTO search_notification_intent VALUES ('n','u1','pending',0,NULL,NULL,NULL,NULL);
    `);
  await client.executeMultiple(
    await readFile(
      new URL("../../../drizzle/0039_polar_admission.sql", import.meta.url),
      "utf8",
    ),
  );
  await client.executeMultiple(`
    INSERT INTO polar_admission_generation VALUES (1,'handoff-A','sandbox','org','2026-01-01T00:00:00.000000Z','active','grant-A');
    INSERT INTO polar_admission_customer VALUES ('u1','customer1','full',NULL,NULL),('u2','customer2','free',NULL,NULL);
    INSERT INTO polar_admission_product VALUES ('lite-month','lite'),('full-month','full');`);
  return {
    client,
    db: drizzle(client),
    url,
    async [Symbol.asyncDispose]() {
      client.close();
      await rm(dir, { force: true, recursive: true });
    },
  };
}

test("a new signed downgrade applies and journals local work once across deliveries and aliases", async () => {
  await using f = await fixture();
  const event = state([], "first");
  expect(await admitPolarEvent(f.db, scope, event, "free")).toEqual({
    status: "applied",
    effectDeliveryId: "first",
  });
  expect(await admitPolarEvent(f.db, scope, event, "free")).toEqual({
    status: "duplicate",
    effectDeliveryId: "first",
  });
  expect(
    await admitPolarEvent(
      f.db,
      scope,
      { ...event, deliveryId: "alias", digest: evidenceHash("alias") },
      "free",
    ),
  ).toEqual({ status: "repeated", effectDeliveryId: "first" });
  expect(
    await admitPolarEvent(
      f.db,
      scope,
      { ...event, digest: evidenceHash("different bytes") },
      "free",
    ),
  ).toEqual({ status: "conflict" });
  expect(
    (
      await f.client.execute(
        "SELECT email_config_version,discord_config_version FROM saved_search",
      )
    ).rows[0],
  ).toMatchObject({ email_config_version: 3, discord_config_version: 6 });
  expect(
    (
      await f.client.execute(
        "SELECT status,last_error FROM search_notification_intent",
      )
    ).rows[0],
  ).toMatchObject({
    status: "cancelled",
    last_error: "alert_entitlement_ended",
  });
  expect(
    Number(
      (await f.client.execute("SELECT updated_at FROM saved_search")).rows[0]
        ?.updated_at,
    ),
  ).toBeGreaterThan(0);
  const [local] = (
    await f.client.execute(
      "SELECT * FROM polar_admission_effect WHERE kind='disable_alerts'",
    )
  ).rows;
  expect(local?.status).toBe("confirmed");
  expect(evidenceHash(String(local?.evidence_json))).toBe(
    String(local?.evidence_sha256),
  );
  expect(
    (await f.client.execute("SELECT count(*) n FROM polar_admission_delivery"))
      .rows[0]?.n,
  ).toEqual(2);
});

test("timestamp conflicts, older downgrades, ambiguous deliveries and mismatched owners roll back completely", async () => {
  await using f = await fixture();
  expect(polarTime("2026-01-01T01:00:10.123456000+01:00")).toBe(at);
  expect(polarTime("2026-02-30T00:00:00Z")).toBeNull();
  const full = state(["full-month"], "new");
  expect((await admitPolarEvent(f.db, scope, full, "full")).status).toBe(
    "applied",
  );
  for (const event of [
    state([], "earlier", "2026-01-01T00:00:10.123455Z"),
    state([], "simultaneous"),
    state([], "before", "2025-12-01T00:00:00Z"),
    { ...state([], "owner"), externalId: "u2" },
    state(["unknown"], "foreign"),
  ])
    expect((await admitPolarEvent(f.db, scope, event, "free")).status).toBe(
      "conflict",
    );
  await f.client.execute("UPDATE search_notification_intent SET attempts=1");
  expect(
    (
      await admitPolarEvent(
        f.db,
        scope,
        state([], "late", "2026-01-01T00:00:10.123457Z"),
        "free",
      )
    ).status,
  ).toBe("conflict");
  expect(
    (
      await f.client.execute(
        "SELECT tier FROM polar_admission_customer WHERE user_id='u1'",
      )
    ).rows[0]?.tier,
  ).toBe("full");
  expect(
    (await f.client.execute("SELECT count(*) n FROM polar_admission_delivery"))
      .rows[0]?.n,
  ).toEqual(1);
  expect(
    (await admitPolarEvent(f.db, { ...scope, generation: "old" }, full, "full"))
      .status,
  ).toBe("fenced");
  await f.client.execute("DELETE FROM polar_admission_generation");
  expect((await admitPolarEvent(f.db, scope, full, "full")).status).toBe(
    "inactive",
  );
});

test("checkout correlation survives retries and never hands a receipt to the wrong operation", async () => {
  await using f = await fixture();
  const now = new Date("2026-01-01T00:00:01Z");
  expect(
    (
      await claimCheckoutBillingOperation({
        database: f.db,
        userId: "u1",
        token: "t1",
        now,
      })
    ).status,
  ).toBe("claimed");
  expect((await admitPolarEvent(f.db, scope, created, "full")).status).toBe(
    "conflict",
  );
  expect(
    await completeBillingOperationClaim({
      database: f.db,
      userId: "u1",
      token: "t1",
      operation: "checkout",
      next: {
        operation: "checkout",
        checkoutId: "checkout1",
        expiresAt: new Date(now.getTime() + 5000),
      },
    }),
  ).toBe(true);
  expect(
    (
      await admitPolarEvent(
        f.db,
        scope,
        { ...created, externalId: "u2", customerId: "customer2" },
        "full",
      )
    ).status,
  ).toBe("conflict");
  expect(
    (
      await admitPolarEvent(
        f.db,
        scope,
        { ...created, checkoutId: "unrelated" },
        "full",
      )
    ).status,
  ).toBe("conflict");
  expect((await admitPolarEvent(f.db, scope, created, "full")).status).toBe(
    "applied",
  );
  expect(
    (await f.client.execute("SELECT state FROM billing_operation")).rows[0]
      ?.state,
  ).toBe("checkout_completed");
  expect(
    (await f.client.execute("SELECT count(*) n FROM polar_admission_checkout"))
      .rows[0]?.n,
  ).toBe(0);
  expect(
    (
      await admitPolarEvent(
        f.db,
        scope,
        { ...created, deliveryId: "later", checkoutId: "another" },
        "full",
      )
    ).status,
  ).toBe("conflict");
});

test("claimed and uncertain external effects are never recycled; confirmation and disabled conversion require exact evidence", async () => {
  await using f = await fixture();
  expect((await admitPolarEvent(f.db, scope, created, "full")).status).toBe(
    "applied",
  );
  const claim = (kind: "conversion" | "subscription_created", token: string) =>
    claimPolarEffect(f.db, scope, "d1", kind, token);
  expect((await claim("subscription_created", "t")).status).toBe("claimed");
  expect((await claim("subscription_created", "t2")).status).toBe("busy");
  const facts = JSON.stringify({ http: 200, providerReceipt: "fixture" }),
    receipt = { evidenceSha256: evidenceHash(facts), evidenceJson: facts };
  expect(
    await finishPolarEffect(
      f.db,
      scope,
      "d1",
      "subscription_created",
      "other",
      { status: "confirmed", ...receipt },
    ),
  ).toBe(false);
  expect(
    await finishPolarEffect(f.db, scope, "d1", "subscription_created", "t", {
      status: "uncertain",
      ...receipt,
    }),
  ).toBe(true);
  expect((await claim("subscription_created", "again")).status).toBe(
    "uncertain",
  );
  expect((await claim("conversion", "ads")).status).toBe("claimed");
  expect(
    await finishPolarEffect(f.db, scope, "d1", "conversion", "ads", {
      status: "disabled",
      ...receipt,
    }),
  ).toBe(true);
  expect((await claim("conversion", "again")).status).toBe("disabled");
  await f.client.execute(
    "DELETE FROM polar_admission_effect WHERE kind='conversion'",
  );
  expect((await claim("conversion", "again")).status).toBe("fenced");
});

test("independent writers and retries leave a single applied business receipt and stable local effects", async () => {
  await using f = await fixture();
  const peer = createClient({ url: f.url });
  try {
    const event = state([], "concurrent");
    const alias = state([], "concurrent-alias");
    // Local SQLite can report a busy writer. The HTTP consumer retries the signed delivery.
    const competing = await Promise.allSettled([
      admitPolarEvent(f.db, scope, event, "free"),
      admitPolarEvent(drizzle(peer), scope, alias, "free"),
    ]);
    expect(
      competing.some(
        (r) => r.status === "fulfilled" && r.value.status === "applied",
      ),
    ).toBe(true);
    for (const candidate of [event, alias])
      expect(["duplicate", "repeated"]).toContain(
        (await admitPolarEvent(f.db, scope, candidate, "free")).status,
      );
    expect(
      (
        await f.client.execute(
          "SELECT COUNT(*) AS n FROM polar_admission_delivery WHERE outcome='applied'",
        )
      ).rows[0]?.n,
    ).toBe(1);
    expect(
      (
        await f.client.execute(
          "SELECT COUNT(*) AS n FROM polar_admission_effect",
        )
      ).rows[0]?.n,
    ).toBe(2);
    const proof = (
      await f.client.execute(
        "SELECT evidence_json,evidence_sha256 FROM polar_admission_effect WHERE kind='disable_alerts'",
      )
    ).rows[0];
    expect(proof?.evidence_sha256).toEqual(
      evidenceHash(String(proof?.evidence_json)),
    );
  } finally {
    peer.close();
  }
});

test("a transferred terminal baseline cannot allocate an unrelated subscription or reissue settled effects", async () => {
  await using f = await fixture();
  await f.client.execute(
    "INSERT INTO polar_admission_subscription VALUES ('archived',NULL,'former','full-month',NULL)",
  );
  expect(
    (
      await admitPolarEvent(
        f.db,
        scope,
        { ...created, subscriptionId: "archived" },
        "full",
      )
    ).status,
  ).toBe("conflict");
  expect((await admitPolarEvent(f.db, scope, created, "full")).status).toBe(
    "applied",
  );
  const fact = JSON.stringify({ requestId: "already-accepted" });
  await f.client.execute(
    "UPDATE polar_admission_delivery SET source='candidate'",
  );
  await f.client.execute({
    sql: "UPDATE polar_admission_effect SET status='confirmed',evidence_sha256=?,evidence_json=? WHERE kind='subscription_created'",
    args: [evidenceHash(fact), fact],
  });
  await f.client.execute(
    "UPDATE polar_admission_generation SET read_end='2026-01-02T00:00:00.000000Z'",
  );
  const retry = await admitPolarEvent(
    f.db,
    scope,
    {
      ...created,
      deliveryId: "vendor-retry",
      digest: evidenceHash("signed-again"),
    },
    "full",
  );
  expect(retry).toEqual({
    status: "repeated",
    effectDeliveryId: created.deliveryId,
  });
  if ("effectDeliveryId" in retry)
    expect(
      (
        await claimPolarEffect(
          f.db,
          scope,
          retry.effectDeliveryId,
          "subscription_created",
          "never",
        )
      ).status,
    ).toBe("confirmed");
});
