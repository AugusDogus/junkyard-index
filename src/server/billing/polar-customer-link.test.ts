import { reconcilePolarRoster } from "./polar-customer-roster";
import { expect, test } from "bun:test";
import { polarAdmissionDatabase } from "../test-support/polar-admission-database";
import { bindPolarCustomer } from "./polar-customer-link";

const scope = {
  generation: "handoff-A",
  organizationId: "org",
  environment: "sandbox",
} as const;
const fresh = {
  externalId: "new",
  id: "new-polar",
  organizationId: "org",
  deletedAt: null,
};
test("signups appear as free and unbound only under an active grant; absent and late Polar customers cause no effects", async () => {
  await using f = await polarAdmissionDatabase();
  await f.client.execute("INSERT INTO user VALUES ('new')");
  const status = async () =>
    (
      await f.client.execute(
        "SELECT customer_id,tier FROM polar_admission_customer WHERE user_id='new'",
      )
    ).rows[0];
  expect(await status()).toMatchObject({ customer_id: null, tier: "free" });
  expect(
    (
      await bindPolarCustomer(f.db, scope, "new", async () => {
        throw Error("not found yet");
      })
    ).status,
  ).toBe("pending");
  for (const response of [
    { ...fresh, externalId: "u1" },
    { ...fresh, organizationId: "other" },
    { ...fresh, deletedAt: new Date() },
    { ...fresh, id: "customer1" },
  ]) {
    expect(
      (await bindPolarCustomer(f.db, scope, "new", async () => response))
        .status,
    ).toBe("conflict");
    expect(await status()).toMatchObject({ customer_id: null, tier: "free" });
  }
  expect(
    (await bindPolarCustomer(f.db, scope, "new", async () => fresh)).status,
  ).toBe("linked");
  expect(await status()).toMatchObject({
    customer_id: "new-polar",
    tier: "free",
  });
  const forbidden = async () => {
    throw Error("existing link should skip verification");
  };
  expect(
    (await bindPolarCustomer(f.db, scope, "new", forbidden, "new-polar"))
      .status,
  ).toBe("linked");
  expect(
    (await bindPolarCustomer(f.db, scope, "new", forbidden, "other")).status,
  ).toBe("conflict");
  await f.client.execute("UPDATE polar_admission_generation SET mode='fenced'");
  await f.client.execute("INSERT INTO user VALUES ('fenced')");
  expect(
    (
      await f.client.execute(
        "SELECT * FROM polar_admission_customer WHERE user_id='fenced'",
      )
    ).rows,
  ).toHaveLength(0);
});

test("deletion, rebinding and grant changes during the Polar read never transfer a stale identity", async () => {
  for (const [mutation, expected] of [
    ["DELETE FROM user WHERE id='new'", "conflict"],
    [
      "INSERT INTO billing_operation VALUES ('new','deleting','token',1000)",
      "conflict",
    ],
    [
      "UPDATE polar_admission_customer SET customer_id='raced' WHERE user_id='new'",
      "conflict",
    ],
    ["UPDATE polar_admission_generation SET grant_id='rearmed'", "fenced"],
    ["UPDATE polar_admission_generation SET mode='fenced'", "fenced"],
    [
      "INSERT INTO polar_admission_subscription VALUES ('old',NULL,'new-polar','full-month',NULL)",
      "conflict",
    ],
  ] as const) {
    await using f = await polarAdmissionDatabase();
    await f.client.execute("INSERT INTO user VALUES ('new')");
    expect(
      (
        await bindPolarCustomer(
          f.db,
          scope,
          "new",
          async () => {
            await f.client.execute(mutation);
            return fresh;
          },
          fresh.id,
        )
      ).status,
    ).toBe(expected);
    expect(
      (
        await f.client.execute(
          "SELECT * FROM polar_admission_customer WHERE customer_id='new-polar'",
        )
      ).rows,
    ).toHaveLength(0);
  }
});

test("pre-fence reconciliation retries unresolved accounts and reports counts without identifiers", async () => {
  await using f = await polarAdmissionDatabase();
  await f.client.execute("INSERT INTO user VALUES ('new')");
  const first = await reconcilePolarRoster(f.db, scope, async () => {
    throw Error("not yet available");
  });
  expect(first).toEqual({
    status: "hold",
    checked: 1,
    pending: 1,
    conflicts: 0,
    linked: 0,
    remaining: 1,
  });
  expect(await reconcilePolarRoster(f.db, scope, async () => fresh)).toEqual({
    status: "complete",
    checked: 1,
    pending: 0,
    conflicts: 0,
    linked: 1,
    remaining: 0,
  });
  expect(
    await reconcilePolarRoster(f.db, scope, async () => {
      throw Error("unexpected lookup");
    }),
  ).toEqual({
    status: "complete",
    checked: 0,
    pending: 0,
    conflicts: 0,
    linked: 0,
    remaining: 0,
  });
});
