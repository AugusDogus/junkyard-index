import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { SiteAssetPath } from "./dashboard-asset.ts";

class InvalidSiteAssetRelease extends Schema.TaggedError<InvalidSiteAssetRelease>()(
  "InvalidSiteAssetRelease",
  { path: Schema.String, reason: Schema.String },
) {}

export const siteAssetRelease = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const files: string[] = [];
  const root = yield* fs.lstat(directory);

  if (root.type !== "Directory")
    return yield* new InvalidSiteAssetRelease({
      path: directory,
      reason: "Use an intact site assembly directory.",
    });

  for (const namespace of ["assets", "_astro"]) {
    const folder = join(directory, namespace);
    const info = yield* fs.lstat(folder);

    if (info.type !== "Directory")
      return yield* new InvalidSiteAssetRelease({
        path: folder,
        reason: "Restore the native build directory before deployment.",
      });
    const entries = yield* fs.readDirectoryEntries(folder);

    if (entries.length === 0)
      return yield* new InvalidSiteAssetRelease({
        path: folder,
        reason: "The asset directory is empty. Restore the matching release assembly.",
      });

    for (const entry of entries) {
      const path = "/" + namespace + "/" + entry.name;

      if (entry.type !== "File" || !Schema.is(SiteAssetPath)(path))
        return yield* new InvalidSiteAssetRelease({
          path: join(folder, entry.name),
          reason: "Expected a regular, content-hashed JS, CSS or WOFF2 build artifact.",
        });
      files.push(path);
    }
  }

  return files;
});
