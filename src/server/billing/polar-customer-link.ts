import { sql } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import {
  oneRow,
  polarFence,
  type AdmissionTransaction,
  type PolarScope,
} from "./polar-admission-event";

/** getExternal is authenticated with the organization's Polar access token. */
export type ReadPolarCustomer = (externalId: string) => Promise<{
  id: string;
  externalId?: string | null;
  organizationId: string;
  deletedAt: Date | null;
}>;

type LinkResult = {
  status: "linked" | "conflict" | "fenced" | "inactive" | "pending";
};
type LinkState = LinkResult | { status: "unbound"; grantId: string };

async function linkState(
  tx: AdmissionTransaction,
  scope: PolarScope,
  userId: string,
  customerId?: string,
  grantId?: string,
): Promise<LinkState> {
  const fence = await polarFence(tx, scope);
  if (fence.status !== "active") return fence;
  if (grantId !== undefined && fence.grantId !== grantId)
    return { status: "fenced" };
  const owner = await oneRow<{
    customer_id: string | null;
    operation: string | null;
  }>(
    tx,
    sql`
    SELECT c.customer_id, b.state AS operation FROM user u
    LEFT JOIN polar_admission_customer c ON c.user_id=u.id
    LEFT JOIN billing_operation b ON b.user_id=u.id WHERE u.id=${userId}`,
  );
  if (!owner || owner.operation === "deleting") return { status: "conflict" };
  if (owner.customer_id !== null)
    return {
      status:
        !customerId || customerId === owner.customer_id ? "linked" : "conflict",
    };
  return { status: "unbound", grantId: fence.grantId };
}

export async function bindPolarCustomer(
  database: LibSQLDatabase,
  scope: PolarScope,
  userId: string,
  read: ReadPolarCustomer,
  expectedId?: string,
  grantId?: string,
): Promise<LinkResult> {
  const before = await database.transaction((tx) =>
    linkState(tx, scope, userId, expectedId, grantId),
  );
  if (before.status !== "unbound") return before;
  let customer: Awaited<ReturnType<ReadPolarCustomer>>;
  try {
    customer = await read(userId);
  } catch {
    // The signup plugin may still be attaching the external ID; Polar redelivers the webhook.
    return { status: "pending" };
  }
  if (
    !customer.id ||
    customer.externalId !== userId ||
    customer.organizationId !== scope.organizationId ||
    customer.deletedAt !== null ||
    (expectedId !== undefined && customer.id !== expectedId)
  )
    return { status: "conflict" };
  return database.transaction(async (tx) => {
    const current = await linkState(
      tx,
      scope,
      userId,
      customer.id,
      before.grantId,
    );
    if (current.status !== "unbound") return current;
    const incompatible = await oneRow<{ bad: number }>(
      tx,
      sql`
      SELECT 1 AS bad FROM polar_admission_customer WHERE customer_id=${customer.id} AND user_id!=${userId}
      UNION ALL SELECT 1 FROM polar_admission_subscription WHERE customer_id=${customer.id} AND user_id IS NOT ${userId}
      UNION ALL SELECT 1 FROM polar_admission_delivery
        WHERE (json_extract(event,'$.customerId')=${customer.id} AND json_extract(event,'$.externalId')!=${userId})
           OR (json_extract(event,'$.externalId')=${userId} AND json_extract(event,'$.customerId')!=${customer.id})
      LIMIT 1`,
    );
    if (incompatible) return { status: "conflict" };
    const updated =
      await tx.run(sql`INSERT INTO polar_admission_customer(user_id,customer_id,tier) VALUES(${userId},${customer.id},'free')
      ON CONFLICT(user_id) DO UPDATE SET customer_id=excluded.customer_id WHERE polar_admission_customer.customer_id IS NULL`);
    return { status: updated.rowsAffected === 1 ? "linked" : "conflict" };
  });
}
