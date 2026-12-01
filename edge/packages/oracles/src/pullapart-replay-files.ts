import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";

const sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const byYard = Schema.Record(Schema.String, Schema.Natural);

const inventory = Schema.Struct({
  sourceSha256: sha256,
  total: Schema.Natural,
  fresh: Schema.Natural,
  totalByYard: byYard,
  freshByYard: byYard,
});

const Manifest = Schema.Struct({
  version: Schema.Literal(1),
  rawVins: Schema.Literal(876),
  documents: Schema.Record(
    Schema.String,
    Schema.Struct({ sha256, bytes: Schema.Natural, rows: Schema.Natural }),
  ),
  previous: inventory,
  current: inventory,
});

export const failReplay = (message: string) => new CaptureFailed({ message });
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function bytesAt(path: string) {
  return Effect.tryPromise({
    try: () => Bun.file(path).bytes(),
    catch: () => failReplay("A Pull-A-Part replay input is missing or unreadable."),
  });
}

export function decodeLines<T>(text: string, schema: Schema.ConstraintDecoder<T, never>) {
  return Effect.try({
    try: () => {
      const decode = Schema.decodeUnknownSync(schema);
      const lines = text.trimEnd().split("\n");

      return lines.map((line) => decode(JSON.parse(line), { onExcessProperty: "error" }));
    },
    catch: () => failReplay("A Pull-A-Part replay row violates its pinned schema."),
  });
}

export const openReplay = Effect.fnUntraced(function* (directory: string, manifestDigest: string) {
  const bytes = yield* bytesAt(join(directory, "manifest.json"));

  if (hash(bytes) !== manifestDigest)
    return yield* failReplay("The archive manifest differs from the custody digest.");

  const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))(
    new TextDecoder().decode(bytes),
  );

  const read = Effect.fnUntraced(function* (name: string) {
    const expected = manifest.documents[name];

    if (!expected) return yield* failReplay("The archive manifest lacks " + name + ".");
    const bytes = yield* bytesAt(join(directory, name));

    if (bytes.length !== expected.bytes || hash(bytes) !== expected.sha256)
      return yield* failReplay("Archived input differs from its manifest: " + name);

    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  });

  return { manifest, read };
});
