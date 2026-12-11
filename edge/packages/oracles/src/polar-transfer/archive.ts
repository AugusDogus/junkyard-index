import { Effect, Redacted, Schema } from "effect";
import { failed, generation, readSqlite, safely } from "../auth-transfer/snapshot.ts";
import { openSqlite } from "../auth-transfer/sqlite.ts";
import { sealTransfer, unsealTransfer } from "../auth-transfer/sealed.ts";
import { backupDigest } from "../billing-transfer/frozen-file.ts";
import { Delivery, Hash, Image, rows, summary } from "./model.ts";
import { legacyImage } from "./legacy.ts";
import { validateImage } from "./validate.ts";

const Archive = Schema.Struct({
  version: Schema.Literal(1),
  backup: Hash,
  auth: Hash,
  image: Image,
});

export type Archive = typeof Archive.Type;

function validateSource(image: Image) {
  validateImage(image);

  if (rows(image, "polar_admission_delivery", Delivery).some((row) => row.source !== "legacy"))
    throw failed(
      "A previous candidate release contributed receipts to this source. Reconcile its original signed settlements before starting a new cutover.",
    );
}

export const captureLedger = Effect.fnUntraced(function* (
  sqlite: string,
  path: string,
  key: Redacted.Redacted<string>,
) {
  const backup = yield* backupDigest(sqlite);

  const archive = yield* safely(() => {
    using file = openSqlite({ path: sqlite, mode: "ro" });

    return file.db.transaction(() => {
      const image = legacyImage(file.db);
      validateSource(image);

      return { version: 1 as const, backup, auth: generation(readSqlite(file.db)), image };
    })();
  }, "Cannot capture the frozen webhook ledger. Check its source schema, scopes and settled effects.");

  if ((yield* backupDigest(sqlite)) !== backup)
    return yield* failed("SQLite changed while capturing webhook receipts.");
  yield* sealTransfer(path, JSON.stringify(archive), key);

  return summary(archive.image);
});

export const openLedger = (path: string, key: Redacted.Redacted<string>) =>
  unsealTransfer(path, key).pipe(
    Effect.flatMap((text) =>
      safely(() => {
        const archive = Schema.decodeUnknownSync(Schema.fromJsonString(Archive))(text);
        validateSource(archive.image);

        return archive;
      }, "Invalid webhook receipt archive. Restore the verified original."),
    ),
  );
