import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Config, Effect, Exit, Redacted, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { publicRoutes } from "./public-routes.ts";
import { inventoryLinkPaths } from "./inventory-link-paths.ts";

const failure = (message: string) => new CaptureFailed({ message });

const capture = Effect.fnUntraced(function* (
  directory: string,
  origin: string,
  path: string,
  headers: Headers,
) {
  const url = new URL(path, origin);
  const time = new Date().toISOString();

  const { response, body } = yield* Effect.tryPromise({
    try: async () => {
      const response = await fetch(url, {
        redirect: "manual",
        credentials: "omit",
        headers,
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
    const [target, output, mode, file, ...extra] = process.argv.slice(2);

    if (!target || !output)
      return yield* failure("Pass an origin or --parallel and a private parent directory.");

    if (mode !== undefined && (mode !== "--inventory-links" || !file || extra.length))
      return yield* failure(
        "Use --inventory-links followed by a private yard directory capture to include legacy URLs.",
      );
    const paths = new Set<string>(publicRoutes.map((route) => route.path));

    if (file) for (const path of yield* inventoryLinkPaths(file)) paths.add(path);

    const destination =
      target === "--parallel" ? yield* Config.String("PARALLEL_MARKETING_URL") : target;

    const origin = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(destination);

    if (!["http:", "https:"].includes(origin.protocol) || origin.href !== origin.origin + "/")
      return yield* failure(
        "Pass a plain HTTP(S) origin without a path, credentials, query or fragment.",
      );

    const headers = new Headers({
      "User-Agent": "JunkyardIndex-Rewrite-Crawler/1.0",
      Accept: "text/html, application/xml, text/plain",
    });

    if (target === "--parallel") {
      if (
        !/^https:\/\/junkyard-index-rewrite-[a-z0-9-]+\.augusdogus\.workers\.dev$/u.test(
          origin.origin,
        )
      )
        return yield* failure(
          "Set PARALLEL_MARKETING_URL to the Junkyard Index Marketing Worker URL from the Alchemy parallel stage.",
        );
      const key = yield* Config.Redacted("PARALLEL_ORACLE_KEY");
      headers.set("authorization", `Bearer ${Redacted.value(key)}`);
    }

    const directory = yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => mkdtemp(join(output, "public-pages-")),
        catch: () => failure("Could not create an archive in the supplied private directory."),
      }),
      (dir) =>
        Effect.gen(function* () {
          const manifest = yield* Effect.forEach(paths, (path) =>
            capture(dir, origin.origin, path, headers),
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

    yield* Effect.logInfo("Captured public responses", { directory, paths: paths.size });
  }),
);
