import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { OrdinaryCaltonRuns } from "./calton-ordinary.ts";
import { caltonOrdinaryQuery } from "./calton-ordinary-query.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [day, path] = process.argv.slice(2);
    const from = Date.parse(day + "T00:00:00Z");

    if (
      !day ||
      !path ||
      !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(from) ||
      new Date(from).toISOString().slice(0, 10) !== day ||
      from + 86400000 > Date.now()
    )
      return yield* new CaptureFailed({
        message: "Pass a closed UTC schedule day and a new private receipt filename.",
      });

    const read = yield* tursoReader;
    const rows: string[] = [];
    yield* read(
      caltonOrdinaryQuery(from, from + 86400000),
      "Calton accepted run and predecessor",
      (row) => {
        rows.push(row);
      },
    );

    const [receipt] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.fromJsonString(OrdinaryCaltonRuns)]),
    )(rows);

    const contents = JSON.stringify(receipt) + "\n";
    yield* publishCapture(path, contents);
    console.log(
      JSON.stringify({ day, sha256: createHash("sha256").update(contents).digest("hex") }),
    );
  }),
);
