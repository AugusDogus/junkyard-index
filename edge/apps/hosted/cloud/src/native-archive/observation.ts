import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { digest, NativeIdentity, uuid } from "./contract.ts";
import { sha256, type NativeArchive } from "./body.ts";
import { NativeArchiveUnavailable } from "./reader.ts";

const clock = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 }));
export const interval = Schema.Struct({ sentAt: clock, receivedAt: clock, finishedAt: clock });

export function observedTimes(headers: Readonly<Record<string, string | undefined>>, day: string) {
  const read = (h: string | undefined) => (h && /^\d{1,16}$/.test(h) ? Number(h) : null);

  const parsed = Schema.decodeUnknownOption(interval)({
    sentAt: read(headers["x-native-sent-at"]),
    receivedAt: read(headers["x-native-received-at"]),
    finishedAt: read(headers["x-native-finished-at"]),
  });

  if (Option.isNone(parsed)) return null;
  const times = parsed.value;

  return times.sentAt <= times.receivedAt &&
    times.receivedAt <= times.finishedAt &&
    new Date(times.sentAt).toISOString().slice(0, 10) === day
    ? times
    : null;
}

const positive = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16_777_216 }));

const retained = {
  status: Schema.Literal(200),
  contentType: Schema.String,
  sha256: digest,
  size: positive,
};

export const donor = Schema.Struct({
  yard: Schema.Literals(["Richmond", "Fort Lee", "Southside"]),
  stock: Schema.String.check(Schema.isPattern(/^\d{12}$/)),
  catalogAttemptId: uuid,
  catalogSha256: digest,
  originalTargetSha256: digest,
});

const photo = {
  donor,
  redirectFrom: Schema.NullOr(uuid),
  hop: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
};

export const redirectStatus = Schema.Literals([301, 302, 303, 307, 308]);

const outcome = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("document"),
    ...retained,
    chesterfieldCatalogTargetSha256: Schema.optionalKey(digest),
  }),
  Schema.Struct({ kind: Schema.Literal("observation"), ...retained }),
  Schema.Struct({ kind: Schema.Literal("negative"), status: Schema.Literal(404) }),
  Schema.Struct({
    kind: Schema.Literal("redirect"),
    status: redirectStatus,
    locationSha256: digest,
    ...photo,
  }),
  Schema.Struct({ kind: Schema.Literal("photo"), ...retained, ...photo }),
]);

const witness = Schema.Struct({ ...interval.fields, outcome });

export type Witness = typeof witness.Type;

const row = Schema.Struct({ identity: NativeIdentity, witness });

export type Observation = typeof row.Type;

export interface ObservationStore<E> {
  find: (id: string) => Effect.Effect<Observation | null, E>;
  save: (value: Observation) => Effect.Effect<boolean, E>;
}

export const privateObservations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const find = (id: string) =>
    Effect.gen(function* () {
      const rows =
        yield* sql`SELECT identity,witness FROM crawl_budget.native_observation WHERE attempt_id=${id}::uuid`;

      if (!rows.length) return null;
      const [value] = yield* Schema.decodeUnknownEffect(Schema.Tuple([row]))(rows);

      return value;
    });

  const save = ({ identity, witness }: Observation) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const id = identity.attemptId;

        const key = JSON.stringify(identity),
          value = JSON.stringify(witness);

        yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${id},35))`;
        yield* sql`INSERT INTO crawl_budget.native_observation(attempt_id,identity,witness)
      SELECT ${id}::uuid,${key}::jsonb,${value}::jsonb WHERE NOT EXISTS
      (SELECT 1 FROM crawl_budget.native_attempt WHERE attempt_id=${id}::uuid) ON CONFLICT DO NOTHING`;

        const matches = yield* sql`SELECT 1 FROM crawl_budget.native_observation
      WHERE attempt_id=${id}::uuid AND identity=${key}::jsonb AND witness=${value}::jsonb`;

        return matches.length === 1;
      }),
    );

  return { find, save };
});

export const observedPath = (a: NativeIdentity) =>
  "archive/observed/" + a.source + "/" + a.day + "/" + a.runId + "/" + a.attemptId + "/body";

// Consumers pin the winning attempt from the source checkpoint. A digest alone
// cannot select a different run, POST body, logical request or donor yard.
export function readObservedAttempt<E, F>(
  expected: NativeIdentity,
  store: ObservationStore<E>,
  archive: Pick<NativeArchive<F>, "readIfSize">,
) {
  return Effect.gen(function* () {
    if (!Schema.is(NativeIdentity)(expected) || expected.stack !== "vercel")
      return yield* new NativeArchiveUnavailable({
        message: "Invalid passive observation identity.",
      });
    const record = yield* store.find(expected.attemptId);

    if (!record || !Schema.toEquivalence(NativeIdentity)(expected, record.identity))
      return yield* new NativeArchiveUnavailable({
        message: "The source checkpoint has no matching physical observation.",
      });
    const { outcome, ...times } = record.witness;
    const source = { ...record.identity, ...times };

    if (outcome.kind === "negative")
      return { ...source, ...outcome, retainedBytes: 0, retainedSha256: sha256("") };

    if (outcome.kind === "redirect" || outcome.kind === "observation")
      return { ...source, ...outcome };
    const bytes = yield* archive.readIfSize(observedPath(expected), outcome.size);

    if (!bytes || bytes.byteLength !== outcome.size || sha256(bytes) !== outcome.sha256)
      return yield* new NativeArchiveUnavailable({
        message: "Observed bytes differ from their pinned receipt. Restore the original object.",
      });

    return { ...source, ...outcome, bytes };
  });
}
