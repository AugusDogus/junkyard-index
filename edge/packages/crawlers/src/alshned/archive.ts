import { Predicate, Schema } from "effect";
import { createHash } from "node:crypto";

const Receipt = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)),
  url: Schema.NonEmptyString.check(Schema.isMaxLength(1000)),
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 * 1024 * 1024 })),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

export const BristolManifest = Schema.Array(Receipt).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(26001),
  Schema.makeFilter((rows) => new Set(rows.map((row) => row.name)).size === rows.length),
);

export const BristolReplay = Schema.Struct({
  archive: Schema.String.check(Schema.isUUID(4)),
  manifestDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  startedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  documents: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 26001 })),
});

export function censusDigest(value: Schema.Json) {
  // Workflow checkpoint serialization can change object key order across executions.
  const canonical = JSON.stringify(value, (_key: string, entry: Schema.Json) =>
    Predicate.isObject(entry)
      ? Object.fromEntries(
          Object.entries(entry).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        )
      : entry,
  );

  return createHash("sha256").update(canonical).digest("hex");
}
