import { captureRows } from "./capture-rows.ts";
import { Effect } from "effect";
import { inventoryQuery } from "./inventory-query.ts";
import { CaptureFailed } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

const program = Effect.gen(function* () {
  const output = process.argv[2];

  if (!output)
    return yield* new CaptureFailed({ message: "Pass a new private inventory snapshot filename." });

  const read = yield* tursoReader;

  const columns = (table: "yard" | "vehicle") =>
    Effect.gen(function* () {
      const names: string[] = [];
      yield* read(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`, table, (name) => {
        names.push(name);
      });

      if (!names.length)
        return yield* new CaptureFailed({
          message: `Missing ${table} schema. Check the Turso origin.`,
        });

      return names;
    });

  const query = inventoryQuery(yield* columns("yard"), yield* columns("vehicle"));

  return yield* captureRows(output, "inventory snapshot", query);
});

console.log(JSON.stringify(await Effect.runPromise(program)));
