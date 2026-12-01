import { createHash } from "node:crypto";
import { closeSync, linkSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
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

  const ioError = () =>
    new CaptureFailed({
      message:
        "Could not write the private inventory snapshot. Check directory permissions, available space and the destination filename.",
    });

  return yield* Effect.acquireUseRelease(
    Effect.try({ try: () => mkdtempSync(join(dirname(output), ".inventory-")), catch: ioError }),
    (dir) =>
      Effect.gen(function* () {
        const path = join(dir, "inventory.ndjson");
        const hash = createHash("sha256");
        let rows = 0;
        yield* Effect.acquireUseRelease(
          Effect.try({ try: () => openSync(path, "wx", 0o600), catch: ioError }),
          (fd) =>
            read(query, "inventory snapshot", (value) => {
              const line = Buffer.from(value + "\n");
              let offset = 0;

              while (offset < line.length) offset += writeSync(fd, line, offset);
              hash.update(line);
              rows++;
            }),
          (fd) => Effect.sync(() => closeSync(fd)),
        );
        yield* Effect.try({ try: () => linkSync(path, output), catch: ioError });

        return { rows, sha256: hash.digest("hex") };
      }),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  );
});

console.log(JSON.stringify(await Effect.runPromise(program)));
