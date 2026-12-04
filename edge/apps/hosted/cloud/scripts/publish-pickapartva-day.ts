import { join, resolve } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { readCensusFile as read } from "./read-census-file.ts";
import { publishPickapartvaDay } from "../src/pickapartva/publish.ts";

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
