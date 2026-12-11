import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { z } from "zod";

const directory = z.string().min(1).parse(process.env.TEST_PG_SOCKET);
assert.ok((await stat(join(directory, ".s.PGSQL.5432"))).isSocket());
const receipt = z
  .object({
    tables: z.array(
      z.object({ table: z.string(), count: z.number(), sha256: z.string() }),
    ),
  })
  .parse(JSON.parse(await readFile(z.string().parse(process.argv[2]), "utf8")));
const db = createClient({
  url: pathToFileURL(join(directory, "legacy.sqlite")).href,
});
try {
  const actual = [];
  for (const table of ["user", "account", "session", "verification"]) {
    const layout = z
      .array(z.object({ name: z.string() }))
      .parse((await db.execute(`PRAGMA table_info("${table}")`)).rows);
    const cells = layout.map(({ name }) => {
      const field = '"' + name.replaceAll('"', '""') + '"';
      return `CASE typeof(${field}) WHEN 'blob' THEN json_object('blob',hex(${field})) WHEN 'real' THEN json_object('real',printf('%!.26g',${field})) ELSE ${field} END`;
    });
    const rows = z
      .array(z.object({ row: z.string() }))
      .parse(
        (
          await db.execute(
            `SELECT json_array(${cells.join(",")}) AS row FROM "${table}" ORDER BY id COLLATE BINARY`,
          )
        ).rows,
      );
    const hash = createHash("sha256");
    for (const item of rows)
      hash.update(createHash("sha256").update(item.row).digest());
    actual.push({ table, count: rows.length, sha256: hash.digest("hex") });
  }
  assert.deepEqual(actual, receipt.tables);
} finally {
  db.close();
}
console.log(
  "All four counts and digests match a separate read through the legacy libSQL client.",
);
