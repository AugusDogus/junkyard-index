import { createHash } from "node:crypto";
import { createReadStream, realpathSync, statSync } from "node:fs";
import { Effect } from "effect";
import { invalid } from "./polar-reconcile-receipt.ts";

// A single-file digest covers the database only when SQLite has no independent journal content.
function idleFile(path: string) {
  const file = realpathSync(path);

  for (const suffix of ["-wal", "-journal"]) {
    const sidecar = statSync(file + suffix, { throwIfNoEntry: false });

    if (sidecar && (!sidecar.isFile() || sidecar.size > 0)) throw Error("Uncheckpointed database");
  }

  if (!statSync(file).isFile()) throw Error("Non-regular database");

  return file;
}

export const fencedBackupSha256 = (path: string) =>
  Effect.tryPromise({
    try: async () => {
      const file = idleFile(path);
      const hash = createHash("sha256");

      for await (const chunk of createReadStream(file)) hash.update(chunk);

      if (idleFile(path) !== file) throw Error("Database target changed");

      return hash.digest("hex");
    },
    catch: () =>
      invalid(
        "The SQLite backup is unreadable, changed, or has an active WAL or journal. Supply an immutable, checkpointed standalone backup.",
      ),
  });
