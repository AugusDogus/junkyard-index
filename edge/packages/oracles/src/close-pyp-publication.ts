import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, Effect, Redacted, Schema } from "effect";
import { closePypSource } from "./pyp-source-close.ts";
import { failPypClose } from "./pyp-checkpoint-chain.ts";
import { pypDay, pypRunId, readPypPublication } from "./pyp-publication.ts";

function scopedBucket(prefix: "PYP_CLOSE_READ" | "PYP_CLOSE_MANIFEST") {
  return Effect.gen(function* () {
    return new Bun.S3Client({
      region: "auto",
      endpoint: "https://2eb48085dd191ee2016d4a0d28498a68.r2.cloudflarestorage.com",
      bucket: "junkyard-index-rewrite-crawlreceipts-parallel-6ismggkdvxg5scdm",
      accessKeyId: Redacted.value(yield* Config.Redacted(prefix + "_ACCESS_KEY")),
      secretAccessKey: Redacted.value(yield* Config.Redacted(prefix + "_SECRET")),
      sessionToken: Redacted.value(yield* Config.Redacted(prefix + "_SESSION")),
    });
  });
}

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const [day, runId] = yield* Schema.decodeUnknownEffect(Schema.Tuple([pypDay, pypRunId]))(
        process.argv.slice(2),
      ).pipe(
        Effect.mapError(() =>
          failPypClose(
            "Pass the UTC source day and lowercase ordinary PYP run UUID as the only arguments.",
          ),
        ),
      );

      const read = yield* scopedBucket("PYP_CLOSE_READ");
      const write = yield* scopedBucket("PYP_CLOSE_MANIFEST");
      const publication = yield* readPypPublication;

      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "pyp-source-close-"))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      );

      const sqlite = yield* Effect.acquireRelease(
        Effect.sync(() => new Database(join(directory, "seen.sqlite"))),
        (db) => Effect.sync(() => db.close()),
      );

      sqlite.exec("CREATE TABLE seen (vin TEXT PRIMARY KEY) WITHOUT ROWID");
      const insert = sqlite.prepare("INSERT OR IGNORE INTO seen(vin) VALUES (?)");

      const remember = sqlite.transaction((vins: readonly string[]) => {
        let count = 0;

        for (const vin of vins) count += insert.run(vin).changes;

        return count;
      });

      const result = yield* closePypSource(day, runId, {
        publication: () =>
          publication(runId).pipe(
            Effect.mapError(() =>
              failPypClose(
                "Could not authenticate the exact accepted Turso publication and its winning head.",
              ),
            ),
          ),
        rememberVins: (vins) =>
          Effect.try({
            try: () => remember(vins),
            catch: () =>
              failPypClose(
                "Could not record exact PYP VIN identities in the private temporary index.",
              ),
          }),
        read: (path, limit) =>
          Effect.tryPromise({
            try: async () => {
              const bytes = new Uint8Array(
                await read
                  .file(path)
                  .slice(0, limit + 1)
                  .arrayBuffer(),
              );

              if (!bytes.byteLength || bytes.byteLength > limit)
                throw new Error("Invalid object size.");

              return bytes;
            },
            catch: () =>
              failPypClose(
                "Could not read a bounded PYP R2 object. Check the source-run prefix and scoped R2 read credentials.",
              ),
          }),
        putManifestIfAbsent: (path, json) =>
          Effect.tryPromise({
            try: async () => {
              const url = write.presign(path, { method: "PUT", expiresIn: 60 });

              const result = await fetch(url, {
                method: "PUT",
                redirect: "error",
                signal: AbortSignal.timeout(30_000),
                headers: { "if-none-match": "*" },
                body: json,
              });

              await result.body?.cancel();

              if (result.status !== 200 && result.status !== 412)
                throw new Error("Conditional PYP manifest write failed.");
            },
            catch: () =>
              failPypClose(
                "Could not conditionally create the verified PYP manifest. Renew the manifest-only R2 credential and retry the same run.",
              ),
          }),
      });

      yield* Effect.logInfo("Verified PYP source close", result);
    }),
  ),
);
