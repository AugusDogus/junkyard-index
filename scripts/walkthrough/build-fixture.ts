import { writeFileSync } from "node:fs";
import { createClient } from "@libsql/client/web";
import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql/web";
import { vehicle } from "../../schema";
import { projectSearchVehicles } from "../../src/server/ingestion/vehicle-search-projection";
import { FIXTURE_PATH } from "./fixture";

// Rebuilds fixture/vehicles.json from a small sample of live vehicles, as
// Algolia stores them. Every statement is a SELECT. Run with the production
// database's read credentials under names Bun never loads from .env files:
//   FIXTURE_TURSO_DATABASE_URL=... FIXTURE_TURSO_AUTH_TOKEN=... \
//     SKIP_ENV_VALIDATION=1 bun --conditions=react-server scripts/walkthrough/build-fixture.ts
// Turso bills rows read: this reads about 1,500 rows (random rowids, not a
// table scan, plus a few make and model lookups on their index).

const RANDOM_ROWIDS = 900;
/** Searches the walkthrough types and the faked saved searches open. */
const TARGETED: { make: string; model?: string; maxYear?: number }[] = [
  { make: "Honda", model: "Civic" },
  { make: "Toyota", model: "Camry" },
  { make: "Ford", model: "F-150" },
  { make: "Chevrolet", model: "Silverado 1500" },
  { make: "Subaru", model: "Outback" },
  { make: "Jeep", model: "Wrangler" },
  { make: "Volvo", maxYear: 2000 },
  { make: "Volvo" },
  { make: "Saab" },
];
const PER_TARGET = 25;
/** Index-only arrays the walkthrough's mock search does not read. */
const DROPPED_FIELDS = new Set([
  "vinPrefixes",
  "vinPositionTokens",
  "searchTokens",
]);

const url = process.env.FIXTURE_TURSO_DATABASE_URL;
const authToken = process.env.FIXTURE_TURSO_AUTH_TOKEN;
if (!url || !authToken) {
  console.error(
    "FIXTURE_TURSO_DATABASE_URL and FIXTURE_TURSO_AUTH_TOKEN must be set. Nothing was read and the committed fixture is unchanged. Copy TURSO_DATABASE_URL and TURSO_AUTH_TOKEN from the production .env into those names for this one command.",
  );
  process.exit(1);
}

const db = drizzle(createClient({ url, authToken }));

const [maxRow] = await db
  .select({ max: sql<number>`max(rowid)` })
  .from(vehicle);
const maxRowid = maxRow?.max ?? 0;
if (maxRowid < 1) {
  console.error("The vehicle table reports no rows. The fixture is unchanged.");
  process.exit(1);
}
const rowids = new Set<number>();
while (rowids.size < RANDOM_ROWIDS)
  rowids.add(1 + Math.floor(Math.random() * maxRowid));

const sampled = await db
  .select()
  .from(vehicle)
  .where(
    and(
      inArray(sql<number>`rowid`, [...rowids]),
      isNull(vehicle.missingSinceAt),
    ),
  );
const targeted = await Promise.all(
  TARGETED.map(({ make, model, maxYear }) =>
    db
      .select()
      .from(vehicle)
      .where(
        and(
          eq(vehicle.make, make),
          model === undefined ? undefined : eq(vehicle.model, model),
          maxYear === undefined ? undefined : lte(vehicle.year, maxYear),
          isNull(vehicle.missingSinceAt),
        ),
      )
      .limit(PER_TARGET),
  ),
);

const byVin = new Map(
  [...sampled, ...targeted.flat()].map((row) => [row.vin, row]),
);
const records = (await projectSearchVehicles(db, [...byVin.values()]))
  .map((record) =>
    Object.fromEntries(
      Object.entries(record).filter(([key]) => !DROPPED_FIELDS.has(key)),
    ),
  )
  .sort((a, b) => String(a.objectID).localeCompare(String(b.objectID)));

writeFileSync(
  FIXTURE_PATH,
  `${JSON.stringify({ generatedAt: new Date().toISOString(), records }, null, 1)}\n`,
);
console.log(
  `Wrote ${records.length} vehicles (${sampled.length} random, ${byVin.size - sampled.length} targeted) to ${FIXTURE_PATH}.`,
);
