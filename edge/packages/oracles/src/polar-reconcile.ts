import { Database, constants } from "bun:sqlite";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { Config, Effect, Schema } from "effect";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { publishCapture } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";
import { fencedBackupSha256 } from "./polar-reconcile-backup.ts";
import { configuredCatalog } from "./polar-reconcile-catalog.ts";
import { readPolar } from "./polar-reconcile-reader.ts";
import { decodePolarReceipt, invalid, sealReceipt } from "./polar-reconcile-receipt.ts";

const idsQuery = 'SELECT id FROM "user" ORDER BY id COLLATE BINARY';
const Owner = Schema.Struct({ id: Schema.NonEmptyString });

const sqliteIds = (path: string) =>
  Effect.try({
    try: () => {
      const file = pathToFileURL(realpathSync(path));
      file.searchParams.set("immutable", "1");

      using db = new Database(
        file.href,
        constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
      );

      return db
        .query(idsQuery)
        .all()
        .map((row) => Schema.decodeUnknownSync(Owner)(row).id);
    },
    catch: () => invalid("Cannot read user IDs from the fenced SQLite backup."),
  });

const observingIds = Effect.gen(function* () {
  const reader = yield* tursoReader;
  const result: string[] = [];
  yield* reader(idsQuery, "Polar owner census", (id) => result.push(id));

  return result;
});

await Effect.runPromise(
  Effect.gen(function* () {
    const [environment, source, output] = process.argv.slice(2);

    if ((environment !== "production" && environment !== "sandbox") || !source || !output)
      return yield* invalid(
        "Pass production|sandbox, a fenced SQLite backup path or --observe-turso, and a new private output filename.",
      );

    const parent = yield* Effect.tryPromise({
      try: () => stat(dirname(output)),
      catch: () => invalid("Cannot inspect the output directory."),
    });

    if (!parent.isDirectory() || (parent.mode & 0o077) !== 0)
      return yield* invalid("Use an owner-only directory for this private billing receipt.");
    const mode = source === "--observe-turso" ? "observation" : "fenced";
    const ids = mode === "observation" ? observingIds : sqliteIds(source);
    const products = yield* configuredCatalog;

    if (environment === "production" && products.length !== 5)
      return yield* invalid(
        "The production handoff requires the historical Polar product alongside the four checkout products.",
      );
    const token = yield* Config.Redacted("POLAR_ACCESS_TOKEN");

    const capture = Effect.gen(function* () {
      return yield* readPolar(environment, products, yield* ids, token);
    });

    const readStartedAt = new Date().toISOString();
    const sourceBackupSha256 = mode === "fenced" ? yield* fencedBackupSha256(source) : null;
    const body = yield* capture;

    if (mode === "fenced" && JSON.stringify(body) !== JSON.stringify(yield* capture))
      return yield* invalid(
        "Two full billing censuses differ. Keep the writer fence and reconcile again.",
      );

    if (mode === "fenced" && sourceBackupSha256 !== (yield* fencedBackupSha256(source)))
      return yield* invalid("The fenced SQLite backup changed during reconciliation.");
    const readCompletedAt = new Date().toISOString();

    const text = JSON.stringify(
      sealReceipt(mode, readStartedAt, readCompletedAt, body, sourceBackupSha256),
    );

    const receipt = yield* decodePolarReceipt(text);
    yield* publishCapture(output, text);

    return {
      mode,
      readStartedAt,
      readCompletedAt,
      accounts: body.accounts.length,
      customers: body.accounts.filter((a) => a.customerId !== null).length,
      products: body.catalog.length,
      subscriptions: body.subscriptions.length,
      active: body.subscriptions.filter((s) => s.active).length,
      lite: body.accounts.filter((a) => a.tier === "lite").length,
      full: body.accounts.filter((a) => a.tier === "full").length,
      outstandingCheckouts: body.outstandingCheckouts,
      sha256: receipt.sha256,
    };
  }).pipe(Effect.tap((result) => Effect.logInfo("Polar reconciliation", result))),
);
