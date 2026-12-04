import { isDeepStrictEqual } from "node:util";
import { Effect, Schema } from "effect";
import { requestDigest } from "./candidate-slot.ts";
import { CandidateWitness } from "./candidate-witness-receipt.ts";
import { CaptureFailed } from "./private-capture.ts";
import { type CorpusFile, pinned, searchRosterHash } from "./search-release-corpus-data.ts";
import {
  CorpusWorker,
  EffectiveRequest,
  Fingerprint,
  PinnedFile,
  readCorpusWorker,
} from "./search-release-corpus-worker.ts";
import { PublicVin } from "./shadow-observation-page.ts";

const snapshot = CandidateWitness.fields.candidate.fields;

const sqlReceipt = Schema.Struct({
  request: EffectiveRequest,
  requestSha256: Fingerprint,
  startedAt: Schema.Natural,
  finishedAt: Schema.Natural,
  before: snapshot.before,
  after: snapshot.after,
  independent: Schema.Struct({
    n: Schema.Natural,
    missing: Schema.Natural,
    unexpected: Schema.Natural,
    sha256: Fingerprint,
  }),
  indexed: Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(1000)),
  inventoryIdentities: Schema.optionalKey(
    Schema.Array(Fingerprint).check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  ),
}).check(
  Schema.makeFilter(
    (row) => row.inventoryIdentities !== undefined || row.indexed.every(Schema.is(PublicVin)),
  ),
);

const physical = Schema.Struct({
  request: EffectiveRequest,
  worker: CorpusWorker,
  sql: Schema.NullOr(PinnedFile),
});

const archive = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("dedicated-search-corpus-run"),
  corpusSha256: Fingerprint,
  observations: Schema.Array(physical),
});

const strict = { onExcessProperty: "error" } as const;

type State = "passed" | "failed" | "unknown";

type RunRange = { from: number; to: number; approvedVersions: readonly string[] };

function measure(row: typeof physical.Type, range: RunRange, seen: Set<string>) {
  const requestKey = requestDigest(row.request);

  const sql = row.sql
    ? Schema.decodeUnknownSync(Schema.fromJsonString(sqlReceipt))(pinned(row.sql), strict)
    : null;

  const reply = readCorpusWorker(row.worker, requestKey, sql?.inventoryIdentities);

  if (seen.has(reply.identity)) throw Error("A physical Worker observation was reused.");
  seen.add(reply.identity);
  const { workerVersion, startedAt, finishedAt, result } = reply;
  const { nbHits } = result;
  const orderedVins = result.hits.map((v) => v.objectID);

  const point = (state: State, reason: string, eligibleSha256: string | null = null) => ({
    requestKey,
    workerVersion,
    at: startedAt,
    nbHits,
    orderedVins,
    eligibleSha256,
    state,
    reason,
  });

  if (!range.approvedVersions.includes(workerVersion)) return point("unknown", "unapproved-worker");

  if (startedAt < range.from || finishedAt >= range.to)
    return point("unknown", "measurement-outside-window");

  if (!sql) return point("unknown", "missing-independent-sql");

  if (sql.requestSha256 !== requestKey || requestDigest(sql.request) !== requestKey)
    throw Error("The SQL receipt describes another request.");

  if (
    sql.startedAt < range.from ||
    sql.finishedAt >= range.to ||
    sql.startedAt > startedAt ||
    sql.finishedAt < finishedAt
  )
    return point("unknown", "independent-sql-outside-measurement");

  if (!sql.before || !sql.after || !isDeepStrictEqual(sql.before, sql.after))
    return point("unknown", "inventory-changed-during-measurement");
  const { n, missing, unexpected, sha256 } = sql.independent;
  const { page, hitsPerPage } = row.request.spec;
  const pageSize = Math.min(hitsPerPage, Math.max(0, n - page * hitsPerPage));

  if (
    missing ||
    unexpected ||
    n !== nbHits ||
    orderedVins.length !== pageSize ||
    result.hits.some((v) => row.request.hidden.includes(v.source)) ||
    !isDeepStrictEqual(orderedVins, sql.indexed) ||
    (n === orderedVins.length &&
      (n === 0 || page === 0) &&
      sha256 !== searchRosterHash(orderedVins))
  )
    return point("failed", "worker-and-independent-sql-differ", sha256);

  return point("passed", "measured-worker-and-independent-sql", sha256);
}

export function readCorpusRun(
  input: CorpusFile | undefined,
  corpusSha256: string,
  approvedVersions: readonly string[],
  from: number,
  to: number,
) {
  return Effect.try({
    try: () => {
      if (!input) return [];
      const data = Schema.decodeUnknownSync(Schema.fromJsonString(archive))(pinned(input), strict);

      if (
        data.corpusSha256 !== corpusSha256 ||
        !Number.isSafeInteger(from) ||
        !Number.isSafeInteger(to) ||
        from >= to
      )
        throw Error("The corpus or observation interval changed.");
      const seen = new Set<string>();

      return data.observations.map((row) => measure(row, { approvedVersions, from, to }, seen));
    },
    catch: () =>
      new CaptureFailed({
        message:
          "Dedicated corpus evidence is inconsistent. Verify the pinned Worker response, request identity, SQL snapshot, and capture interval.",
      }),
  });
}
