import { openSqlite, sqlRows, type AuthSqlite } from "./sqlite.ts";
import { createHash } from "node:crypto";
import { Cause, Effect, Result, Schema } from "effect";
import { encodedRow } from "../turso-table.ts";

export const tables = ["user", "account", "session", "verification"] as const;

export type Table = (typeof tables)[number];

export const columns = {
  user: [
    "id",
    "name",
    "email",
    "email_verified",
    "image",
    "created_at",
    "updated_at",
    "discord_id",
    "discord_app_installed",
    "location_preference_mode",
    "location_zip_code",
    "location_lat",
    "location_lng",
    "terms_accepted_at",
    "terms_version",
  ],
  account: [
    "id",
    "account_id",
    "provider_id",
    "user_id",
    "access_token",
    "refresh_token",
    "id_token",
    "access_token_expires_at",
    "refresh_token_expires_at",
    "scope",
    "password",
    "created_at",
    "updated_at",
  ],
  session: [
    "id",
    "expires_at",
    "token",
    "created_at",
    "updated_at",
    "ip_address",
    "user_agent",
    "user_id",
  ],
  verification: ["id", "identifier", "value", "expires_at", "created_at", "updated_at"],
} as const;

export const kind = (name: string) => {
  if (name.endsWith("_at")) return "timestamp";

  if (name === "email_verified" || name === "discord_app_installed") return "boolean";

  if (name === "location_lat" || name === "location_lng") return "real";

  return "text";
};

class TransferFailure extends Schema.TaggedError<TransferFailure>()("TransferFailure", {
  message: Schema.String,
}) {}

export const failed = (message: string) => new TransferFailure({ message });

export const safely = <A>(f: () => A, message: string) =>
  Effect.try({
    try: f,
    catch: (cause) => (cause instanceof TransferFailure ? cause : failed(message)),
  });

const Rows = Schema.Array(Schema.String);

export const Snapshot = Schema.Struct({
  user: Rows,
  account: Rows,
  session: Rows,
  verification: Rows,
});

export type Snapshot = typeof Snapshot.Type;

const Real = Schema.Struct({ real: Schema.String });
const Cell = Schema.Union([Schema.Null, Schema.String, Schema.Int, Real]);

const decodeRow = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Cell)));

export function values(table: Table, row: string) {
  const cells = decodeRow(row);

  if (cells.length !== columns[table].length || !Schema.is(Schema.String)(cells[0]))
    throw failed(`Invalid ${table} capture layout. Verify the source schema and capture again.`);

  return cells.map((cell, index) => {
    const name = columns[table][index];

    if (!name) throw failed("Missing captured column.");

    if (cell === null) return null;
    const storage = kind(name);

    if (storage === "real" && Schema.is(Real)(cell) && Number.isFinite(Number(cell.real)))
      return Number(cell.real);

    if (storage === "text" && Schema.is(Schema.String)(cell)) return cell;

    if (storage === "timestamp" && Schema.is(Schema.Int)(cell)) return cell;

    if (storage === "boolean" && (cell === 0 || cell === 1)) return cell;
    throw failed(`Invalid ${table}.${name} storage type. Review the source value privately.`);
  });
}

export const encoded = (table: Table) => encodedRow(columns[table].map((name) => ({ name })));

export function readSqlite(db: AuthSqlite): Snapshot {
  function read(table: Table) {
    const layout = Schema.decodeUnknownSync(
      Schema.Array(Schema.Struct({ name: Schema.String, pk: Schema.Int })),
    )(db.prepare(`PRAGMA table_info("${table}")`).all());

    if (
      layout.length !== columns[table].length ||
      layout.some((c, i) => c.name !== columns[table][i] || c.pk !== (i === 0 ? 1 : 0))
    )
      throw failed(`Unreviewed ${table} layout. Compare the source catalog with migration 21.`);

    return sqlRows(
      db,
      `SELECT ${encoded(table)} AS row FROM "${table}" ORDER BY id COLLATE BINARY`,
    );
  }

  return {
    user: read("user"),
    account: read("account"),
    session: read("session"),
    verification: read("verification"),
  };
}

export function receipts(snapshot: Snapshot) {
  return tables.map((table) => {
    const hash = createHash("sha256");
    let previous: Buffer | undefined;

    for (const row of snapshot[table]) {
      const [id] = values(table, row);

      if (!Schema.is(Schema.String)(id)) throw failed("Invalid primary key.");
      const key = Buffer.from(id);

      if (previous && previous.compare(key) >= 0)
        throw failed(`Unordered or duplicate ${table} IDs. Repeat the capture.`);
      previous = key;
      hash.update(createHash("sha256").update(row).digest());
    }

    return { table, count: snapshot[table].length, sha256: hash.digest("hex") };
  });
}

export const generation = (snapshot: Snapshot) =>
  createHash("sha256")
    .update(JSON.stringify(receipts(snapshot)))
    .digest("hex");

export function captureSqlite(path: string) {
  return safely(() => {
    using source = openSqlite({ path, mode: "ro" });
    const db = source.db;

    return db.transaction(() => readSqlite(db))();
  }, "Source capture failed. Supply a readable fenced SQLite backup with the reviewed auth tables.");
}

// Database errors can include bound credentials in their details. Keep only reviewed diagnostics.
export const protectDatabase = (message: string) =>
  Effect.catchCause((cause) => {
    const error = Cause.findError(cause);

    return Effect.fail(
      Result.isSuccess(error) && error.success instanceof TransferFailure
        ? error.success
        : failed(message),
    );
  });
