import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { readPublicDocument } from "./public-document.ts";

const Manifest = Schema.NonEmptyArray(
  Schema.Struct({
    origin: Schema.optional(Schema.URLFromString),
    path: Schema.String.check(Schema.isPattern(/^\/(?!\/)[^\\#\s]*$/u)),
    kind: Schema.NonEmptyString,
    status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
    location: Schema.NullOr(Schema.String),
    file: Schema.String.check(Schema.isPattern(/^[0-9a-f]{20}\.gz$/u)),
    sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
    time: Schema.NonEmptyString,
  }),
);

const readPageManifest = Effect.fnUntraced(function* (directory: string) {
  const input = yield* Effect.tryPromise({
    try: () => Bun.file(join(directory, "manifest.json")).text(),
    catch: () => new CaptureFailed({ message: "Could not read the public page manifest." }),
  });

  const rows = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))(input);
  const paths = new Set(rows.map((row) => row.path));

  if (paths.size !== rows.length)
    return yield* new CaptureFailed({ message: "Duplicate path in public page manifest." });

  return rows;
});

type Row = (typeof Manifest.Type)[number];

const readBody = Effect.fnUntraced(function* (directory: string, row: Row) {
  const body = yield* Effect.tryPromise({
    try: async () =>
      Bun.gunzipSync(new Uint8Array(await Bun.file(join(directory, row.file)).arrayBuffer())),
    catch: () => new CaptureFailed({ message: `Missing or corrupt gzip body for ${row.path}.` }),
  });

  if (createHash("sha256").update(body).digest("hex") !== row.sha256)
    return yield* new CaptureFailed({
      message: `SHA-256 differs from the manifest for ${row.path}.`,
    });

  return new TextDecoder().decode(body);
});

export const readProductionBodies = Effect.fnUntraced(function* (
  directory: string,
  paths: readonly string[],
) {
  const rows = yield* readPageManifest(directory);

  return yield* Effect.forEach(paths, (path) =>
    Effect.gen(function* () {
      const row = rows.find((entry) => entry.path === path);

      if (row?.origin?.origin !== "https://junkyardindex.com" || row.status !== 200)
        return yield* new CaptureFailed({
          message: `Missing a production 200 capture for ${path}.`,
        });

      return { path, body: yield* readBody(directory, row) };
    }),
  );
});

export const readProductionSearchBodies = (directory: string) =>
  readProductionBodies(directory, ["/search", "/search?q=audi"]);

export const readPublicArchive = Effect.fnUntraced(function* (
  directory: string,
  role?: "production" | "candidate",
) {
  const rows = yield* readPageManifest(directory);

  if (role) {
    const origins = new Set(rows.map((row) => row.origin?.origin));

    if (
      origins.size !== 1 ||
      origins.has(undefined) ||
      (role === "production") !== origins.has("https://junkyardindex.com")
    )
      return yield* new CaptureFailed({
        message: `Expected one ${role} origin throughout the archive. Capture production and the parallel app independently.`,
      });
  }

  const pages = yield* Effect.forEach(rows, (row) =>
    Effect.gen(function* () {
      const body = yield* readBody(directory, row);
      const doc = yield* readPublicDocument(row.path, body, row.status);

      return [row.path, { status: row.status, location: row.location, ...doc }] as const;
    }),
  );

  return new Map(pages);
});

export type PublicArchive = Effect.Success<ReturnType<typeof readPublicArchive>>;
