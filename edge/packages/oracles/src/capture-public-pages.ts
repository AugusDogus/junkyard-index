import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Exit, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { publicRoutes } from "./public-routes.ts";

const failure = (message: string) => new CaptureFailed({ message });

const capture = Effect.fnUntraced(function* (directory: string, origin: string, path: string) {
  const url = new URL(path, origin);
  const time = new Date().toISOString();

  const { response, body } = yield* Effect.tryPromise({
    try: async () => {
      const response = await fetch(url, {
        redirect: "manual",
        credentials: "omit",
        headers: {
          "User-Agent": "JunkyardIndex-Rewrite-Crawler/1.0",
          Accept: "text/html, application/xml, text/plain",
        },
        signal: AbortSignal.timeout(45_000),
      });

      return { response, body: new Uint8Array(await response.arrayBuffer()) };
    },
    catch: () => failure(`Could not capture the complete response to GET ${path}.`),
  });

  const file = createHash("sha256").update(path).digest("hex").slice(0, 20) + ".gz";
  yield* Effect.tryPromise({
    try: () => writeFile(join(directory, file), Bun.gzipSync(body), { flag: "wx", mode: 0o600 }),
    catch: () => failure(`Could not store the response body for ${path}.`),
  });

  return {
    origin,
    path,
    kind: path.endsWith(".xml") ? "sitemap" : path === "/robots.txt" ? "robots" : "page",
    time,
    status: response.status,
    location: response.headers.get("location"),
    file,
    sha256: createHash("sha256").update(body).digest("hex"),
  };
});

await Effect.runPromise(
  Effect.gen(function* () {
    const [target, output] = process.argv.slice(2);

    if (!target || !output)
      return yield* failure(
        "Pass a production or candidate origin and a private parent directory.",
      );
    const origin = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(target);

    if (!["http:", "https:"].includes(origin.protocol) || origin.href !== origin.origin + "/")
      return yield* failure(
        "Pass a plain HTTP(S) origin without a path, credentials, query or fragment.",
      );

    const directory = yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => mkdtemp(join(output, "public-pages-")),
        catch: () => failure("Could not create an archive in the supplied private directory."),
      }),
      (dir) =>
        Effect.gen(function* () {
          const manifest = yield* Effect.forEach(publicRoutes, (route) =>
            capture(dir, origin.origin, route.path),
          );

          yield* Effect.tryPromise({
            try: () =>
              writeFile(join(dir, "manifest.json"), JSON.stringify(manifest), {
                flag: "wx",
                mode: 0o600,
              }),
            catch: () => failure("Could not store the completed public page manifest."),
          });

          return dir;
        }),
      (dir, exit) =>
        Exit.isFailure(exit)
          ? Effect.promise(() => rm(dir, { recursive: true, force: true }))
          : Effect.void,
    );

    yield* Effect.logInfo("Captured public responses", { directory, paths: publicRoutes.length });
  }),
);
