import { SavedUrgiisDocument } from "@junkyard-index/crawlers/urgiis-census";
import { URGIIS_DOCUMENT_BYTES, hasUrgiisReadBudget } from "@junkyard-index/crawlers/urgiis-limits";
import { createHash } from "node:crypto";
import { Result, Schema } from "effect";
import { CensusIdentity, CensusPlan } from "../publication/contracts.ts";

export const UrgiisManifest = Schema.Struct({
  source: Schema.Literal("urgiis"),
  day: CensusIdentity.fields.day,
  runId: CensusIdentity.fields.runId,
  startedAt: CensusPlan.fields.startedAt,
  tenants: Schema.Array(
    Schema.Struct({
      code: Schema.NonEmptyString,
      bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
      sha256: CensusIdentity.fields.closureSha256,
    }),
  ),
});

const decode = Schema.decodeUnknownResult(Schema.fromJsonString(SavedUrgiisDocument), {
  onExcessProperty: "error",
});

// Hash the original JSONL bytes, including the terminator and held-yard tail.
// The native 4 MiB body limit can expand sixfold under JSON string escaping.
export async function* archiveDocuments(
  open: () => AsyncIterable<Uint8Array>,
  budget: { requests: number; bytes: number },
  entry: (typeof UrgiisManifest.Type)["tenants"][number],
) {
  const hash = createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const maximumLine = 6 * URGIIS_DOCUMENT_BYTES + 4096;
  let bytes = 0;
  let pending = "";

  for await (const chunk of open()) {
    bytes += chunk.byteLength;

    if (bytes > entry.bytes)
      throw new Error("URG archive exceeds the sealed byte count for " + entry.code);
    hash.update(chunk);
    const lines = decoder.decode(chunk, { stream: true }).split("\n");

    for (const [i, line] of lines.entries()) {
      pending += line;

      if (pending.length > maximumLine)
        throw new Error("Oversized URG archive row for " + entry.code);

      if (i + 1 < lines.length) {
        const row = decode(pending);

        if (Result.isFailure(row))
          throw new Error("Malformed URL/HTML record in the archived URG census for " + entry.code);
        const nativeBytes = Buffer.byteLength(row.success.html);

        if (
          nativeBytes > URGIIS_DOCUMENT_BYTES ||
          !hasUrgiisReadBudget(budget.requests, budget.bytes)
        )
          throw new Error(
            "The archived URG census exceeded its native document or source budget at " +
              entry.code,
          );
        budget.bytes += nativeBytes;
        budget.requests++;
        yield row.success;
        pending = "";
      }
    }
  }

  if (decoder.decode() || pending || bytes !== entry.bytes || hash.digest("hex") !== entry.sha256)
    throw new Error("URG archive checksum, length or final newline differs for " + entry.code);
}
