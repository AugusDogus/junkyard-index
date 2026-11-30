import { sql } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import {
  bindPolarCustomer,
  type ReadPolarCustomer,
} from "./polar-customer-link";
import { oneRow, polarFence, type PolarScope } from "./polar-admission-event";

interface RosterCounts {
  checked: number;
  linked: number;
  pending: number;
  conflicts: number;
}

type RosterResult = RosterCounts &
  (
    | { status: "inactive" | "fenced" }
    | { status: "hold" | "complete"; remaining: number }
  );

const unbound = sql`FROM user u LEFT JOIN polar_admission_customer c ON c.user_id=u.id WHERE c.customer_id IS NULL`;

/** A finite pass. Users created while it runs are counted by the final check. */
export async function reconcilePolarRoster(
  db: LibSQLDatabase,
  scope: PolarScope,
  read: ReadPolarCustomer,
): Promise<RosterResult> {
  const start = await db.transaction(async (tx) => {
    const fence = await polarFence(tx, scope);
    if (fence.status !== "active") return fence;
    const upper = await oneRow<{ id: string | null }>(
      tx,
      sql`SELECT max(u.id) AS id ${unbound}`,
    );
    return {
      status: "ready",
      grantId: fence.grantId,
      upper: upper?.id ?? "",
    } as const;
  });
  const counts = { checked: 0, linked: 0, pending: 0, conflicts: 0 };
  if (start.status !== "ready") return { status: start.status, ...counts };
  let after = "";
  for (;;) {
    const users = await db.all<{ id: string }>(
      sql`SELECT u.id ${unbound} AND u.id>${after} AND u.id<=${start.upper} ORDER BY u.id LIMIT 100`,
    );
    if (users.length === 0) break;
    for (const row of users) {
      const result = await bindPolarCustomer(
        db,
        scope,
        row.id,
        read,
        undefined,
        start.grantId,
      );
      counts.checked++;
      switch (result.status) {
        case "linked":
          counts.linked++;
          break;
        case "pending":
          counts.pending++;
          break;
        case "conflict":
          counts.conflicts++;
          break;
        case "fenced":
        case "inactive":
          return { status: result.status, ...counts };
      }
      after = row.id;
    }
  }
  return db.transaction<RosterResult>(async (tx) => {
    const fence = await polarFence(tx, scope);
    if (fence.status !== "active" || fence.grantId !== start.grantId)
      return { status: "fenced", ...counts };
    const [row] = await tx.all<{ n: number }>(
      sql`SELECT count(*) AS n ${unbound}`,
    );
    if (!row) throw Error("Polar roster count unavailable");
    return {
      status:
        row.n === 0 && counts.conflicts === 0 && counts.pending === 0
          ? "complete"
          : "hold",
      ...counts,
      remaining: row.n,
    };
  });
}
