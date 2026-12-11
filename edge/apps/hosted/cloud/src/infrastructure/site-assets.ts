import { Effect, FileSystem, Path, Schema } from "effect";

class SiteAssetCollision extends Schema.TaggedError<SiteAssetCollision>()("SiteAssetCollision", {
  relative: Schema.String,
  sources: Schema.Array(Schema.String),
}) {}

export const assembleSite = (marketing: string, dashboardClient: string, output: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const files = new Map<string, string>();

    for (const folder of [marketing, dashboardClient]) {
      for (const relative of yield* fs.readDirectory(folder, { recursive: true })) {
        if (
          relative.endsWith(".map") ||
          relative.split(path.sep).some((part) => part.startsWith("."))
        )
          continue;
        const source = path.join(folder, relative);

        if ((yield* fs.lstat(source)).type !== "File") continue;
        const previous = files.get(relative);

        if (previous !== undefined)
          return yield* new SiteAssetCollision({ relative, sources: [previous, source] });
        files.set(relative, source);
      }
    }

    yield* fs.remove(output, { recursive: true, force: true });
    yield* fs.makeDirectory(output, { recursive: true });

    for (const [relative, source] of files) {
      const destination = path.join(output, relative);

      yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
      yield* fs.copyFile(source, destination);
    }
  });
