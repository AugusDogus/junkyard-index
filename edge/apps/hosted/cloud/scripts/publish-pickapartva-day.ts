import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { conflict } from "../src/publication/source-policy.ts";
import { publishPickapartvaDay } from "../src/pickapartva/publish.ts";

const read = (path: string, limit: number, exact = false) =>
  Effect.tryPromise({
    try: async () => {
      const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );

      try {
        const stat = await file.stat();

        if (!stat.isFile() || !stat.size || stat.size > limit || (exact && stat.size !== limit))
          throw new Error("Invalid private evidence size.");

        const bytes = Buffer.alloc(stat.size + 1);
        let offset = 0;

        while (offset < bytes.length) {
          const read = await file.read(bytes, offset, bytes.length - offset, offset);

          if (!read.bytesRead) break;
          offset += read.bytesRead;
        }

        if (offset !== stat.size) throw new Error("Private evidence size changed during read.");

        return bytes.subarray(0, offset);
      } finally {
        await file.close();
      }
    },
    catch: () => conflict("Missing, changed or oversized Pick-A-Part VA day-close evidence."),
  });

await Effect.runPromise(
  Effect.gen(function* () {
    const root = resolve(yield* Config.String("PICKAPARTVA_CLOSED_EXPORT"));
    const acceptedPin = yield* Config.String("PICKAPARTVA_ACCEPTANCE_SHA256");
    const manifestPin = yield* Config.String("PICKAPARTVA_MANIFEST_SHA256");
    const url = yield* Config.Redacted("PG_PICKAPARTVA_PUBLISH_URL");
    const accepted = yield* read(join(root, "accepted.json"), 32_768);
    const manifest = yield* read(join(root, "manifest.json"), 8_388_608);

    const receipt = yield* publishPickapartvaDay(acceptedPin, manifestPin, accepted, manifest, {
      readIfSize: (key, size) => read(join(root, key), size, true),
    }).pipe(Effect.provide(PgClient.layer({ url, prepare: false, maxConnections: 1 })));

    yield* Effect.logInfo("Published verified Pick-A-Part VA inventory", { receipt });
  }),
);
