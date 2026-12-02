import { Schema } from "effect";
import { digest, uuid } from "../../src/native-archive/contract.ts";
import { donor } from "../../src/native-archive/observation.ts";

const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const pointer = Schema.Struct({ day, chunkId: uuid, sha256: digest });

export const accepted = Schema.Struct({
  version: Schema.Literal(1),
  pagesProcessed: Schema.Natural,
  winners: Schema.Array(pointer).check(Schema.isBetweenLength(1, 10000)),
  ordinary: Schema.Struct({
    source: Schema.Literal("chesterfield"),
    status: Schema.Literal("accepted"),
    legacyRunId: uuid,
    acceptedAt: Schema.Natural,
    vehicles: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
    observedVins: Schema.Array(Schema.String),
    recordsProcessed: Schema.Natural,
    recordsRejected: Schema.Natural,
    duplicateVehicles: Schema.Natural,
  }),
});

const catalogRole = Schema.Struct({
  kind: Schema.Literal("catalog"),
  key: Schema.String,
  requestBodySha256: digest,
});

const photoRole = Schema.Struct({
  kind: Schema.Literal("photo"),
  key: Schema.String,
  donor,
  redirectFrom: Schema.NullOr(uuid),
});

const attempt = Schema.Struct({
  id: uuid,
  method: Schema.String,
  role: Schema.Union([catalogRole, photoRole, Schema.Struct({ kind: Schema.Literal("store") })]),
  urlSha256: digest,
  sentAtMs: Schema.Natural,
  receivedAt: Schema.NullOr(Schema.Natural),
  finishedAtMs: Schema.Natural,
  status: Schema.NullOr(Schema.Natural),
  locationSha256: Schema.NullOr(digest),
  bodySha256: Schema.NullOr(digest),
  challenge: Schema.Boolean,
});

export const journal = Schema.Struct({
  version: Schema.Literal(1),
  complete: Schema.Literal(true),
  chunkId: uuid,
  runId: uuid,
  startedAt: Schema.Natural,
  closedAt: Schema.Natural,
  stepId: Schema.NonEmptyString,
  stepAttempt: Schema.Natural,
  cursorSha256: digest,
  next: Schema.Struct({
    cursorSha256: digest,
    status: Schema.Literals(["paused", "complete"]),
    pagesProcessed: Schema.Natural,
  }),
  attempts: Schema.Array(attempt).check(Schema.isBetweenLength(1, 512)),
  cacheHits: Schema.Array(Schema.Struct({ ...donor.fields, hash: digest })),
});
