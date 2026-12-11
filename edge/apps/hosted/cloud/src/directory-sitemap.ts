import { DirectoryEntry } from "@junkyard-index/inventory/directory-catalog";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sitemapResponse } from "./inventory/sitemap-response.ts";

const Stored = Schema.Tuple([Schema.Struct({ entries: Schema.Array(DirectoryEntry) })]);

export const readDirectorySitemap = (kind: "chains" | "hubs" | "makes") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [catalog] = yield* Schema.decodeUnknownEffect(Stored)(
      yield* sql`SELECT entries FROM inventory.current_directory_sitemap WHERE kind=${kind}`,
    );

    return sitemapResponse(catalog.entries);
  });
