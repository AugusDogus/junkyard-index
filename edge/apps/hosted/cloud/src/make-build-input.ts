import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Schema } from "effect";

class CatalogWriteFailed extends Schema.TaggedError<CatalogWriteFailed>()(
  "CatalogWriteFailed",
  {},
) {}

// The catalog exceeds the OS limit for a single environment value. The digest
// identifies an immutable input and participates in Alchemy's build cache key.
export const storeMakeBuildInput = (catalog: string) =>
  Effect.tryPromise({
    try: async () => {
      const folder = "../../marketing/.astro";
      const digest = createHash("sha256").update(catalog).digest("hex");
      const temporary = join(folder, randomUUID() + ".tmp");
      await mkdir(folder, { recursive: true });

      try {
        await writeFile(temporary, catalog, { flag: "wx", mode: 0o600 });
        await rename(temporary, join(folder, digest + ".json"));
      } finally {
        await rm(temporary, { force: true });
      }

      return digest;
    },
    catch: () => new CatalogWriteFailed(),
  });
