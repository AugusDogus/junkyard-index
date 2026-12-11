import { expect, test } from "bun:test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path } from "effect";
import { assembleSite } from "./site-assets.ts";

test("site assembly keeps public files, detects collisions before replacement and drops stale assets", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const marketing = path.join(root, "marketing");
      const dashboard = path.join(root, "client");
      const output = path.join(root, "site");

      const write = (folder: string, relative: string, value: string) =>
        Effect.gen(function* () {
          const name = path.join(folder, relative);

          yield* fs.makeDirectory(path.dirname(name), { recursive: true });
          yield* fs.writeFileString(name, value);
        });

      yield* write(marketing, "build-data/yard.html", "yard shell");
      yield* write(dashboard, "assets/search.js", "hydration");
      yield* write(dashboard, "assets/search.js.map", "private map");
      yield* write(dashboard, ".vite/manifest.json", "manifest");
      yield* write(output, "stale.html", "previous");
      yield* write(dashboard, "build-data/yard.html", "collision");
      const error = yield* Effect.flip(assembleSite(marketing, dashboard, output));

      expect(error._tag).toBe("SiteAssetCollision");
      expect(yield* fs.readFileString(path.join(output, "stale.html"))).toBe("previous");
      yield* fs.remove(path.join(dashboard, "build-data/yard.html"));
      yield* assembleSite(marketing, dashboard, output);
      expect(yield* fs.readFileString(path.join(output, "assets/search.js"))).toBe("hydration");
      expect(yield* fs.readFileString(path.join(output, "build-data/yard.html"))).toBe(
        "yard shell",
      );

      for (const skipped of ["stale.html", ".vite/manifest.json", "assets/search.js.map"])
        expect(yield* fs.exists(path.join(output, skipped))).toBeFalse();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  ));
