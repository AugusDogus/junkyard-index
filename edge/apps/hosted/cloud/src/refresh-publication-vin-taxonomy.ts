import { createHash } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { refreshVinTaxonomy } from "./publication/refresh-vin-taxonomy.ts";
import { conflict } from "./publication/source-policy.ts";
import { parseVinTaxonomyCapture } from "./publication/vin-taxonomy-capture.ts";

const program = Effect.gen(function* () {
  const [path, expected] = process.argv.slice(2);

  if (!path || !expected || !/^[a-f0-9]{64}$/u.test(expected))
    return yield* conflict("Pass a private VIN taxonomy capture and its SHA-256.");

  const bytes = yield* Effect.tryPromise({
    try: () => Bun.file(path).arrayBuffer(),
    catch: () => conflict("Could not read the private VIN taxonomy capture."),
  });

  if (createHash("sha256").update(new Uint8Array(bytes)).digest("hex") !== expected)
    return yield* conflict("VIN taxonomy capture checksum differs. Restore the verified capture.");

  const capture = yield* parseVinTaxonomyCapture(Buffer.from(bytes).toString("utf8"));
  const url = yield* Config.Redacted("PG_MIGRATION_URL");

  return yield* refreshVinTaxonomy(capture).pipe(
    Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
  );
});

console.log(JSON.stringify(await Effect.runPromise(program)));
