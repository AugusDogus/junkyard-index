import { MakeCapture, capturedMakePaths } from "@junkyard-index/inventory/make-pages";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Config, Effect, Exit, Redacted, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { readPublicArchive } from "./public-archive.ts";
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
    const [target, output, ...options] = process.argv.slice(2);

    if (!target || !output)
      return yield* failure("Pass an origin or --parallel and a private parent directory.");

    const paths = new Set<string>(publicRoutes.map((route) => route.path));

    for (let index = 0; index < options.length; index += 2) {
      const option = options[index];
      const file = options[index + 1];

      if (!file) return yield* failure("Each route option needs a private capture path.");

      if (option === "--inventory-links") {
        for (const path of yield* inventoryLinkPaths(file)) paths.add(path);
      } else if (option === "--chain-links") {
        const archived = yield* readPublicArchive(file, "production");
        const urls = archived.get("/chains/sitemap.xml")?.sitemap;

        if (!urls?.size)
          return yield* failure("The production archive needs a nonempty chain sitemap.");

        for (const url of urls.keys()) {
          const match = /^https:\/\/junkyardindex\.com(\/chains\/[a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(
            url,
          );

          if (!match?.[1])
            return yield* failure("Unexpected destination in the archived chain sitemap.");
          paths.add(match[1]);
        }
      } else if (option === "--make-links") {
        const input = yield* Effect.tryPromise({
          try: () => Bun.file(file).text(),
          catch: () => failure("Could not read the make-page rollup and URL history capture."),
        });

        const makeCapture = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(MakeCapture))(
          input,
        );

        for (const path of capturedMakePaths(makeCapture)) paths.add(path);

        for (const slug of [
          "VW",
          "chevy",
          "F-o-r-d",
          "misc",
          "rewrite-no-such-make",
          "%66ord",
          "%46ord",
          "%63hevy",
          "ford%2Fanything",
          "Mercedes%20Benz",
        ])
          paths.add("/cars/" + slug);
      } else if (option === "--region-links") {
        const archived = yield* readPublicArchive(file, "production");
        const urls = archived.get("/junkyards/sitemap.xml")?.sitemap;
        const regions = [];

        for (const url of urls?.keys() ?? []) {
          const match =
            /^https:\/\/junkyardindex\.com(\/junkyards\/[a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(url);

          if (match?.[1]) regions.push(match[1]);
        }

        if (!regions.length)
          return yield* failure(
            "The production yard sitemap needs at least one state or province destination.",
          );

        for (const region of regions) paths.add(region);
      } else {
        return yield* failure(
          "Use --make-links with a make capture, --inventory-links with a yard capture or --chain-links or --region-links with a production page archive.",
        );
      }
    }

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
