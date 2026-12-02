import { isAbsolute } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, ManagedRuntime, Redacted } from "effect";
import { readNativeArchive } from "../src/native-archive/read.ts";
import { materializeWinningChesterfield } from "./chesterfield/winning.ts";

const [root, output, pin, started, previous, origin] = process.argv.slice(2);

if (
  !root ||
  !output ||
  !pin ||
  !started ||
  !previous ||
  !origin ||
  !isAbsolute(root) ||
  !isAbsolute(output)
)
  throw Error(
    "Supply the absolute private inputs and new output directory, accepted-head SHA, ordinary reference epoch ms, previous published count and app origin.",
  );

const config = await Effect.runPromise(
  Effect.gen(function* () {
    return {
      bucket: yield* Config.String("CRAWL_RECEIPTS_BUCKET"),
      accessKeyId: Redacted.value(yield* Config.Redacted("CRAWL_S3_ACCESS_KEY")),
      secretAccessKey: Redacted.value(yield* Config.Redacted("CRAWL_S3_SECRET")),
      sessionToken: Redacted.value(yield* Config.Redacted("CRAWL_S3_SESSION")),
      url: yield* Config.Redacted("PG_READONLY_URL"),
    };
  }),
);

const bucket = new Bun.S3Client({
  bucket: config.bucket,
  region: "auto",
  endpoint: "https://2eb48085dd191ee2016d4a0d28498a68.r2.cloudflarestorage.com",
  accessKeyId: config.accessKeyId,
  secretAccessKey: config.secretAccessKey,
  sessionToken: config.sessionToken,
});

const runtime = ManagedRuntime.make(
  PgClient.layer({ url: config.url, maxConnections: 1, prepare: false }),
);

try {
  const result = await materializeWinningChesterfield(
    root,
    output,
    pin,
    Number(started),
    Number(previous),
    origin,
    (id) =>
      runtime.runPromise(
        readNativeArchive(
          { kind: "observed", identity: id },
          {
            readIfSize: (key, n) =>
              Effect.tryPromise(async () => {
                const file = bucket.file(key);

                if (
                  !Number.isSafeInteger(n) ||
                  n < 1 ||
                  n > 8000000 ||
                  (await file.stat()).size !== n
                )
                  return null;
                const bytes = new Uint8Array(await file.slice(0, n + 1).arrayBuffer());

                return bytes.length === n ? bytes : null;
              }),
          },
        ),
      ),
  );

  console.log(JSON.stringify(result));
} finally {
  await runtime.dispose();
}
