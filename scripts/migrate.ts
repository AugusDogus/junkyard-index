import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { migrate } from "drizzle-orm/sqlite-proxy/migrator";

const pypDraftSql =
  "ALTER TABLE `ingestion_source_run` ADD `pyp_native_receipt_head` text;";
const pypDraftHash =
  "c18e48f959ff4437503675c7f0ef232e4feca0bc9136037436eceacf3013eb33";

// The shared preview could have applied this exact ALTER as draft 0038.
// SQLite cannot add a column conditionally. Adopt it only with both receipts.
async function hasPypDraft(client: Client): Promise<boolean> {
  const draft = await client.execute({
    sql: `SELECT 1 FROM __drizzle_migrations
      WHERE hash = ? AND created_at = ?
        AND NOT EXISTS (SELECT 1 FROM __drizzle_migrations WHERE created_at >= ?)`,
    args: [pypDraftHash, 1796486400001, 1796572800003],
  });
  if (!draft.rows.length) return false;

  const column = await client.execute(`
    SELECT 1 FROM pragma_table_xinfo('ingestion_source_run')
    WHERE name = 'pyp_native_receipt_head' AND upper(type) = 'TEXT'
      AND "notnull" = 0 AND dflt_value IS NULL AND pk = 0 AND hidden = 0
  `);
  if (!column.rows.length) {
    throw new Error(
      "The PYP draft migration was recorded, but its nullable receipt column does not match. Inspect ingestion_source_run before retrying.",
    );
  }
  return true;
}

export async function migrateRelease(client: Client, migrationsFolder: string) {
  const db = drizzle(async (sql, args) => {
    const result = await client.execute({ sql, args });
    return { rows: result.rows.map((row) => Array.from(row)) };
  });
  await migrate(
    db,
    async (statements) => {
      const alter = statements.indexOf(pypDraftSql);
      if (alter >= 0 && (await hasPypDraft(client)))
        statements.splice(alter, 1);
      // Drizzle supplies the complete ordered batch, including the canonical
      // hash/timestamp insert. Commit all pending entries together with libSQL.
      await client.migrate(statements);
    },
    { migrationsFolder },
  );
}

if (import.meta.main) {
  // Explicit Kit options (including --help and --config) keep their CLI semantics.
  const args = process.argv.slice(2);
  if (args.length) {
    const kit = Bun.spawn(["drizzle-kit", "migrate", ...args], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    process.exit(await kit.exited);
  }
  const { default: config } = await import("../drizzle.config");
  const client = createClient(config.dbCredentials);
  try {
    await migrateRelease(client, "./drizzle");
  } finally {
    client.close();
  }
}
