import { createHash } from "node:crypto";
import { closeSync, linkSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

export const captureRows = (output: string, operation: string, query: `SELECT ${string}`) =>
  Effect.gen(function* () {
    const read = yield* tursoReader;

    const ioError = () =>
      new CaptureFailed({
        message:
          "Could not write the private production capture. Check directory permissions, available space and the destination filename.",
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
              read(query, operation, (value) => {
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
