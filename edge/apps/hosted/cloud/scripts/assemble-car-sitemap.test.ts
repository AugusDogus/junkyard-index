import { expect, test } from "bun:test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Result } from "effect";
import { join } from "node:path";
import { assembleCarSitemap } from "./assemble-car-sitemap.ts";

test("publishes only canonical indexable pages and rejects stale, missing or extra pages", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();

      const write = (path: string, robots: string, canonical = path) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(join(root, path), { recursive: true });
          yield* fs.writeFileString(
            join(root, path, "index.html"),
            `<html><head><meta name="robots" content="${robots}"><link rel="canonical" href="https://junkyardindex.com${canonical}"></head></html>`,
          );
        });

      yield* write("/cars/ford", "index, follow");
      yield* write("/cars/ford/focus", "noindex, follow");
      const paths = ["/cars/ford"];

      const publish = (members: string[]) =>
        assembleCarSitemap(root, { paths: members, published: 1000 });

      yield* publish(paths);
      const file = join(root, "cars/sitemap.xml");
      const xml = yield* fs.readFileString(file);
      expect(xml).toContain("<loc>https://junkyardindex.com/cars/ford</loc>");
      expect(xml).toContain("<lastmod>1970-01-01T00:00:01.000Z</lastmod>");
      expect(xml).not.toContain("focus");

      for (const stale of [
        [],
        [...paths, "/cars/ford/focus"],
        [...paths, "/cars/ford/fusion"],
        [...paths, ...paths],
      ])
        expect(Result.isFailure(yield* Effect.result(publish(stale)))).toBeTrue();
      yield* write("/cars/ford/focus", "noindex, follow", "/cars/ford");
      expect(Result.isFailure(yield* Effect.result(publish(paths)))).toBeTrue();
      expect(yield* fs.readFileString(file)).toBe(xml);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  ));
