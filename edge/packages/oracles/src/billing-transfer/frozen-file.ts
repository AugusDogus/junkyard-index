import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Effect } from "effect";
import { failed } from "../auth-transfer/snapshot.ts";

export const backupDigest = (path: string) =>
  Effect.tryPromise({
    try: async () => {
      for (const suffix of ["-wal", "-journal"]) {
        const sidecar = Bun.file(path + suffix);

        if ((await sidecar.exists()) && (await stat(path + suffix)).size > 0)
          throw failed("A live SQLite sidecar exists.");
      }

      const hash = createHash("sha256");

      for await (const bytes of createReadStream(path)) hash.update(bytes);

      return hash.digest("hex");
    },
    catch: () =>
      failed(
        "Billing requires a verified standalone SQLite backup. Close the backup writer and retain any active WAL with its source.",
      ),
  });
