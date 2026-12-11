import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

const row = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]));

await Effect.runPromise(
  Effect.gen(function* () {
    const output = process.argv[2];

    if (!output)
      return yield* new CaptureFailed({ message: "Pass a new private URL history filename." });

    const read = yield* tursoReader;
    const rows: (typeof row.Type)[] = [];
    const digest = createHash("sha256");

    // Bounded primary-key traversal. Hash raw SQLite row bytes as capture:turso does.
    yield* read(
      "SELECT json_array(from_path,to_path) FROM vehicle_model_redirect ORDER BY from_path LIMIT 6501",
      "model URL history",
      (value) => {
        rows.push(Schema.decodeUnknownSync(row)(value));
        digest.update(createHash("sha256").update(value).digest());
      },
    );

    if (rows.length === 0 || rows.length > 6500)
      return yield* new CaptureFailed({
        message: "URL history is empty or exceeds the capture read budget. Check its source count.",
      });

    yield* publishCapture(output, JSON.stringify(rows));

    yield* Effect.logInfo("Captured model URL history", {
      rows: rows.length,
      sha256: digest.digest("hex"),
    });
  }),
);
