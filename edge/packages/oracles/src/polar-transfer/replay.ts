import { Schema } from "effect";
import { failed } from "../auth-transfer/snapshot.ts";
import type { AuthSqlite } from "../auth-transfer/sqlite.ts";
import type { Archive } from "./archive.ts";
import { legacyImage, insertRecord, clearMutable } from "./legacy.ts";
import { Generation, Hash, rows, summary, type Image, type RecordImage } from "./model.ts";

const Marker = Schema.Struct({
  baseline: Hash,
  digest: Hash,
  barrier: Schema.String,
  generation: Schema.String,
});

const key = (r: RecordImage) => JSON.stringify([r.relation, r.row_key]);

export function prepareAdmissionReplay(db: AuthSqlite, archive: Archive, next: Image) {
  const unexpected = db
    .prepare(`SELECT 1 FROM sqlite_schema WHERE type='trigger' AND (substr(tbl_name,1,16)='polar_admission_' OR tbl_name='jyi_polar_replay') UNION ALL
    SELECT 1 FROM sqlite_schema s JOIN pragma_foreign_key_list(s.name) f WHERE s.type='table' AND substr(f."table",1,16)='polar_admission_' AND substr(s.name,1,16)<>'polar_admission_' LIMIT 1`)
    .get();

  if (unexpected)
    throw failed("An unreviewed trigger or dependent table can change the webhook recovery image.");
  db.exec(
    "CREATE TABLE IF NOT EXISTS jyi_polar_replay(singleton INTEGER PRIMARY KEY CHECK(singleton=1),baseline TEXT NOT NULL,digest TEXT NOT NULL,barrier TEXT NOT NULL,generation TEXT NOT NULL)",
  );

  const [marker] = Schema.decodeUnknownSync(Schema.Array(Marker))(
    db
      .prepare("SELECT baseline,digest,barrier,generation FROM jyi_polar_replay WHERE singleton=1")
      .all(),
  );

  const original = summary(archive.image);
  const before = legacyImage(db);
  const [current] = rows(before, "polar_admission_generation", Generation);
  const [frozen] = rows(next, "polar_admission_generation", Generation);

  if (
    !current ||
    !frozen ||
    current.mode !== "fenced" ||
    frozen.mode !== "fenced" ||
    (marker &&
      (marker.baseline !== original.digest ||
        marker.barrier !== current.read_end ||
        marker.generation !== current.generation)) ||
    current.read_end > frozen.read_end ||
    (marker && current.read_end === frozen.read_end && current.generation !== frozen.generation) ||
    summary(before).digest !== (marker?.digest ?? original.digest)
  )
    throw failed(
      "The fenced legacy webhook image or its latest rollback marker changed. Preserve both copies.",
    );
  const final = new Map(next.map((r) => [key(r), r]));
  const existing = new Set<string>();

  for (const record of before) {
    if (
      record.relation === "polar_admission_generation" ||
      record.relation === "polar_admission_customer" ||
      record.relation === "polar_admission_checkout"
    )
      continue;
    const id = key(record);
    existing.add(id);

    if (JSON.stringify(final.get(id)) !== JSON.stringify(record))
      throw failed(
        "A previously recovered immutable delivery, settlement or subscription changed.",
      );
  }

  const added = next.filter(
    (r) => r.relation === "polar_admission_delivery" && !existing.has(key(r)),
  ).length;

  // These two foreign keys follow users and checkout operations. Quiesce them
  // within this SQLite transaction, then restore verified final bindings after both replays.
  clearMutable(db, "polar_admission_checkout");
  clearMutable(db, "polar_admission_customer");

  return () => {
    db.prepare(
      "UPDATE polar_admission_generation SET generation=?,read_end=? WHERE singleton=1 AND mode='fenced'",
    ).run(frozen.generation, frozen.read_end);

    for (const relation of [
      "polar_admission_customer",
      "polar_admission_subscription",
      "polar_admission_checkout",
      "polar_admission_delivery",
      "polar_admission_effect",
    ] as const) {
      for (const record of next)
        if (record.relation === relation && !existing.has(key(record))) insertRecord(db, record);
    }

    const receipt = summary(legacyImage(db));

    if (receipt.digest !== summary(next).digest)
      throw failed("Combined webhook rollback row counts, foreign keys or exact readbacks differ.");
    db.prepare(
      "INSERT INTO jyi_polar_replay VALUES(1,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET digest=excluded.digest,barrier=excluded.barrier,generation=excluded.generation",
    ).run(original.digest, receipt.digest, frozen.read_end, frozen.generation);

    return { ...receipt, added, readEnd: frozen.read_end, generation: frozen.generation };
  };
}
