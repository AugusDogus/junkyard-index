import { Effect } from "effect";
import { sitemapResponse } from "./inventory/sitemap-response.ts";
import { readSitemap, type SnapshotReader } from "./yard-snapshots/reader.ts";

export const readDirectorySitemap = (reader: SnapshotReader, kind: "chains" | "hubs" | "makes") =>
  readSitemap(reader, kind).pipe(Effect.map(sitemapResponse));
