import { BuyerAccess } from "@junkyard-index/search";
import { Option, Schema } from "effect";
import { digest } from "./candidate-slot.ts";
import type { CorpusFile } from "./search-release-corpus-data.ts";
import { Fingerprint } from "./search-release-corpus-worker.ts";
import { PublicVin } from "./shadow-observation-page.ts";

const binding = Schema.Struct({
  side: Schema.Literals(["legacy", "candidate"]),
  requestSha256: Fingerprint,
  responseSha256: Fingerprint,
  capturedAt: Schema.String,
  tier: BuyerAccess.fields.tier,
});

type Binding = typeof binding.Type;

const receipt = Schema.fromJsonString(
  Schema.Struct({
    ...binding.fields,
    vins: Schema.Array(PublicVin).check(
      Schema.makeFilter((ids) => new Set(ids).size === ids.length),
    ),
  }),
);

const read = Schema.decodeUnknownOption(receipt, { onExcessProperty: "error" });

// An exact response can itself contain the complete scoped roster. A partial
// page needs independently archived eligibility for this request and instant.
export function goldenRoster(
  file: CorpusFile | undefined,
  expected: Binding,
  visible: readonly string[],
  total: number,
  page: number,
) {
  if (!file) return page === 0 && visible.length === total ? visible : undefined;

  if (digest(file.bytes) !== file.sha256) return undefined;
  const result = read(file.bytes);

  if (Option.isNone(result)) return undefined;
  const r = result.value;

  if (
    r.side !== expected.side ||
    r.requestSha256 !== expected.requestSha256 ||
    r.responseSha256 !== expected.responseSha256 ||
    r.tier !== expected.tier ||
    r.capturedAt !== expected.capturedAt ||
    r.vins.length !== total
  )
    return undefined;
  const ids = new Set(r.vins);

  return visible.every((v) => ids.has(v)) ? r.vins : undefined;
}
