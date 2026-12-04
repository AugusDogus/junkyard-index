import { join } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { prepareGopullitDay } from "../src/gopullit/day.ts";
import { publishGopullitDay } from "../src/gopullit/publish.ts";
import { readCensusFile } from "./read-census-file.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const root = yield* Config.String("GOPULLIT_CLOSED_EXPORT");
    const acceptanceFile = yield* Config.String("GOPULLIT_ACCEPTANCE_FILE");
    const pin = yield* Config.String("GOPULLIT_ACCEPTANCE_SHA256");
    const accepted = yield* readCensusFile(acceptanceFile, 32_768);
    const manifest = yield* readCensusFile(join(root, "manifest.json"), 2_097_152);

    const day = yield* prepareGopullitDay(pin, accepted, manifest, ({ sha256, bytes }) =>
      readCensusFile(join(root, "bodies", sha256), bytes, true),
    );

    const url = yield* Config.Redacted("PG_GOPULLIT_PUBLISH_URL");

    const receipt = yield* publishGopullitDay(day).pipe(
      Effect.provide(PgClient.layer({ url, prepare: false, maxConnections: 1 })),
    );

    yield* Effect.logInfo("Published verified Go Pull-It inventory", { receipt });
  }),
);
