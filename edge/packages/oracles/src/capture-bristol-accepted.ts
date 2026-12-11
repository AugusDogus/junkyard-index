import { BristolAcceptedReceipt } from "@junkyard-index/crawlers/bristol-accepted-receipt";
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { bristolAcceptedQuery } from "./bristol-accepted-query.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

const result = Schema.fromJsonString(
  Schema.Struct({
    examined: Schema.Natural,
    latest: Schema.Array(BristolAcceptedReceipt),
  }),
);

await Effect.runPromise(
  Effect.gen(function* () {
    const path = process.argv[2];

    if (!path)
      return yield* new CaptureFailed({
        message: "Pass a new private Bristol accepted-publication receipt filename.",
      });
    const read = yield* tursoReader;
    const rows: string[] = [];

    yield* read(bristolAcceptedQuery, "Bristol accepted inventory publication", (row) => {
      rows.push(row);
    });
    const [row] = yield* Schema.decodeUnknownEffect(Schema.Tuple([result]))(rows);
    const latest = row.latest[0];

    if (row.examined >= 257 || row.latest.length !== 1 || !latest)
      return yield* new CaptureFailed({
        message: `Cannot establish a unique Bristol publication from ${row.examined} examined source runs and ${row.latest.length} latest matches. Inspect the production ledger before bootstrap.`,
      });
    const contents = JSON.stringify(latest) + "\n";

    yield* publishCapture(path, contents);
    yield* Effect.logInfo("Captured Bristol accepted publication", {
      examined: row.examined,
      uniqueVehicles: latest.uniqueVehicles,
      publishedAt: latest.publishedAt,
      sha256: createHash("sha256").update(contents).digest("hex"),
    });
  }),
);
