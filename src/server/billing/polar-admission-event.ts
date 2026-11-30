import { createHash } from "node:crypto";
import { z } from "zod";
import { sql, type SQL } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";

const id = z.string().min(1);
const base = {
  deliveryId: id,
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  occurredAt: id,
  organizationId: id,
  customerId: id,
  externalId: id,
};
export const AdmissionEvent = z.discriminatedUnion("type", [
  z.object({
    ...base,
    type: z.literal("subscription.created"),
    subscriptionId: id,
    checkoutId: id.nullable(),
    productId: id,
  }),
  z.object({
    ...base,
    type: z.literal("customer.state_changed"),
    productIds: z.array(id),
  }),
]);
export type PolarEvent = z.infer<typeof AdmissionEvent>;
export type PolarScope = {
  environment: "sandbox" | "production";
  organizationId: string;
  generation: string;
};
export type AdmissionTransaction = Parameters<
  Parameters<LibSQLDatabase["transaction"]>[0]
>[0];
export const evidenceHash = (text: string) =>
  createHash("sha256").update(text).digest("hex");

export function polarTime(time: string) {
  const parts =
    /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d{1,6})0*)?(?:Z|[+-]\d\d:\d\d)$/u.exec(
      time,
    );
  const epoch = Date.parse(time);
  if (!parts || !Number.isFinite(epoch)) return null;
  const day = new Date(parts[1] + "T00:00:00Z");
  if (
    !Number.isFinite(day.getTime()) ||
    day.toISOString().slice(0, 10) !== parts[1]
  )
    return null;
  return (
    new Date(epoch).toISOString().slice(0, 19) +
    "." +
    (parts[2] ?? "").padEnd(6, "0") +
    "Z"
  );
}

export const productIds = (event: PolarEvent) =>
  event.type === "subscription.created"
    ? [event.productId]
    : [...event.productIds].sort();
export function sameBusiness(first: PolarEvent, next: PolarEvent) {
  if (
    first.organizationId !== next.organizationId ||
    first.externalId !== next.externalId ||
    first.customerId !== next.customerId
  )
    return false;
  if (
    first.type === "subscription.created" &&
    next.type === "subscription.created"
  )
    return (
      first.subscriptionId === next.subscriptionId &&
      first.productId === next.productId &&
      first.checkoutId === next.checkoutId
    );
  return (
    first.type === next.type &&
    polarTime(first.occurredAt) === polarTime(next.occurredAt) &&
    JSON.stringify(productIds(first)) === JSON.stringify(productIds(next))
  );
}

// Drizzle's libSQL raw get() normalizes an absent row as an object and throws.
export async function oneRow<T>(
  tx: AdmissionTransaction,
  query: SQL,
): Promise<T | undefined> {
  const [row] = await tx.all<T>(query);
  return row;
}

export async function polarFence(tx: AdmissionTransaction, scope: PolarScope) {
  const row = await oneRow<{
    environment: string;
    organization_id: string;
    generation: string;
    read_end: string;
    mode: string;
    grant_id: string | null;
  }>(tx, sql`SELECT * FROM polar_admission_generation WHERE singleton=1`);
  if (!row) return { status: "inactive" } as const;
  if (
    row.environment !== scope.environment ||
    row.organization_id !== scope.organizationId ||
    row.generation !== scope.generation ||
    row.mode !== "active" ||
    !row.grant_id ||
    polarTime(row.read_end) !== row.read_end
  )
    return { status: "fenced" } as const;
  return {
    status: "active",
    readEnd: row.read_end,
    grantId: row.grant_id,
  } as const;
}
