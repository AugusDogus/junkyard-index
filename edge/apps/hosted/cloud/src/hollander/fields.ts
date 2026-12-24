import { createHash } from "node:crypto";
import { Schema } from "effect";
import { censusDigest } from "@junkyard-index/crawlers/bristol-archive";
import { digestBytes } from "@junkyard-index/crawlers/hollander-archive";
import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";

const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

const schema = Schema.Struct({
  yards: Schema.Array(
    Schema.Struct({
      code: Schema.String,
      metadata: digest,
      vehicles: digest,
      count: Schema.Natural,
    }),
  ).check(Schema.isMinLength(HOLLANDER_YARDS.length), Schema.isMaxLength(HOLLANDER_YARDS.length)),
  observedVins: digest,
});

// Hash one record at a time in publication order to bound temporary strings at the largest yard.
export function hollanderFieldDigest(rows: readonly Schema.Json[]) {
  const hash = createHash("sha256");

  for (const row of rows) hash.update(censusDigest(row)).update("\n");

  return hash.digest("hex");
}

export function checkPublicationFields(bytes: Uint8Array, sha: string) {
  if (bytes.length > 65536 || digestBytes(bytes) !== sha)
    throw new Error("The winning Hollander field digest archive changed.");

  const fields = Schema.decodeUnknownSync(Schema.fromJsonString(schema))(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    { onExcessProperty: "error" },
  );

  const pending = new Map(fields.yards.map((y) => [y.code, y]));

  for (const [i, y] of HOLLANDER_YARDS.entries()) {
    if (fields.yards[i]?.code !== y.code || pending.get(y.code)?.metadata !== censusDigest(y))
      throw new Error("Hollander registry fields differ from the winning yard " + y.code);
  }

  return {
    yard(code: string, rows: readonly Schema.Json[]) {
      const expected = pending.get(code);

      if (
        !expected ||
        expected.count !== rows.length ||
        expected.vehicles !== hollanderFieldDigest(rows)
      )
        throw new Error(
          "Candidate vehicle fields differ from the winning Hollander checkpoint at " + code,
        );
      pending.delete(code);
    },
    close(observedVins: readonly string[], preserved: readonly string[]) {
      if (
        pending.size !== preserved.length ||
        preserved.some((code) => pending.get(code)?.count !== 0) ||
        censusDigest([...observedVins]) !== fields.observedVins
      )
        throw new Error(
          "Hollander preserved yards or protected identities differ from the winning checkpoint.",
        );
    },
  };
}
