import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { Effect } from "effect";
import { conflict } from "../src/publication/source-policy.ts";

export const readCensusFile = (path: string, limit: number, exact = false) =>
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
    catch: () =>
      conflict("Missing, changed or oversized private day-close evidence at " + path + "."),
  });
