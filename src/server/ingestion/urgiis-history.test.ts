import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import { UrgiisCursor } from "./urgiis-cursor";
import {
  loadUrgiisPublishedCursor,
  urgiisPublishedStatePath,
} from "./urgiis-history";
import {
  createTestClient,
  TEST_SCHEMA,
} from "./durable-ingestion-test-fixtures";

const terminal = (statePath: string, tenants = URGIIS_TENANTS) =>
  UrgiisCursor.checkpoint(
    {
      source: "urgiis",
      version: 2,
      scope: UrgiisCursor.initial(tenants).scope,
      startedAt: 1,
      asOf: 1,
      statePath,
      stateHash: "offline-census",
      requests: 0,
      bytes: 0,
      phase: "complete",
      completed: tenants.map((t) => ({
        code: t.code,
        accepted: t.minimumInventory,
      })),
    },
    tenants,
  );

test("only an accepted, successful, published census seeds history", async () => {
  const { client, cleanup } = createTestClient();
  const database = drizzle(client);
  try {
    await client.executeMultiple(TEST_SCHEMA);
    expect(await loadUrgiisPublishedCursor(database)).toBeNull();
    for (const [id, published, status, acceptance] of [
      ["accepted", 100, "success", "accepted"],
      ["unpublished", null, "success", "accepted"],
      ["failed", 300, "error", "rejected"],
      ["rejected", 400, "success", "rejected"],
    ] as const) {
      await client.execute({
        sql: "insert into ingestion_run (id, source, status, started_at, last_progress_at, inventory_published_at) values (?, 'urgiis', 'success', 1, 1, ?)",
        args: [id, published],
      });
      await client.execute({
        sql: "insert into ingestion_source_run (id, run_id, source, status, acceptance_status, next_cursor, started_at) values (?, ?, 'urgiis', ?, ?, ?, 1)",
        args: [id, id, status, acceptance, UrgiisCursor.serialize(terminal(id))],
      });
    }
    expect(await loadUrgiisPublishedCursor(database)).toEqual(
      terminal("accepted"),
    );
    // A census published under another tenant list still seeds its unchanged
    // tenants.
    await client.execute({
      sql: "update ingestion_source_run set next_cursor = ? where id = 'accepted'",
      args: [
        UrgiisCursor.serialize(
          terminal("accepted", URGIIS_TENANTS.slice(1)),
          URGIIS_TENANTS.slice(1),
        ),
      ],
    });
    expect(await urgiisPublishedStatePath(database)).toBe("accepted");
    await client.execute(
      "update ingestion_source_run set next_cursor = 'corrupt' where id = 'accepted'",
    );
    expect(await loadUrgiisPublishedCursor(database)).toBe("corrupt");
  } finally {
    cleanup();
  }
});
