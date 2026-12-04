import { Effect, Schema } from "effect";
import { arioOwner, decodeArioDirectory, decodeArioGroup, type ArioGroup } from "./ario.ts";
import { autoRecyclerDay, autoRecyclerDigest as hash } from "./archive.ts";
import { assessArioYard, splitArioWindow } from "./census.ts";
import { autoRecyclerDestination, nativeAutoRecyclerRequest } from "./request.ts";
import { arioLocationCode, ARIO_CUSTOMER_YARDS } from "./yards.ts";

const bootstrap = "https://ario.autorecycler.io/";
const bundle = /^https:\/\/ario\.autorecycler\.io\/assets\/index-[\w-]+\.js$/;
const rankUrl = "https://zqfzqcyteuemzbnwtmcr.supabase.co/functions/v1/search-inventory";
const directoryUrl = autoRecyclerDestination({ kind: "directory" }).url;
const pilotSlugs = new Set(["cfc-recycling", "cash-n-carry-pull-your-part-savannah-ga"]);
const roster = ARIO_CUSTOMER_YARDS.filter(({ slug }) => pilotSlugs.has(slug));

const uuid = Schema.String.check(Schema.isUUID(4));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const natural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

const timestamp = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }),
);

export const ArioOrdinaryRelease = Schema.Struct({
  day,
  runId: uuid,
  legacyRunId: uuid,
  manifest: digest,
});

export type ArioOrdinaryRelease = typeof ArioOrdinaryRelease.Type;

const yardOracle = Schema.Struct({
  code: Schema.String,
  accepted: natural,
  vinSha256: digest,
});

const manifest = Schema.Struct({
  day,
  legacyRunId: uuid,
  sourceRunId: Schema.NonEmptyString,
  startedAt: timestamp,
  commitStartedAt: Schema.optionalKey(timestamp),
  publishedAt: timestamp,
  checkpoints: Schema.NonEmptyArray(digest).check(Schema.isMaxLength(120)),
  yards: Schema.Array(yardOracle).check(Schema.isMinLength(2), Schema.isMaxLength(2)),
});

const reading = Schema.Struct({
  phase: Schema.Literal("ario-read"),
  sha256: digest,
  offset: natural,
  closing: Schema.Boolean,
  retryAt: Schema.NullOr(timestamp),
});

const closing = Schema.Struct({
  phase: Schema.Literal("ario"),
  sha256: digest,
  yardIndex: Schema.Literal(0),
});

const physical = Schema.Struct({
  method: Schema.Literals(["GET", "POST"]),
  url: Schema.String,
  sentAt: timestamp,
  receivedAt: timestamp,
  finishedAt: Schema.NullOr(timestamp),
  status: Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 599 })),
  challenge: Schema.Boolean,
  requestSha256: digest,
  yards: Schema.Array(Schema.String).check(Schema.isMaxLength(34)),
  offset: Schema.NullOr(natural),
});

const segment = Schema.Struct({
  version: Schema.Literal(1),
  step: Schema.Struct({ runId: uuid, stepId: Schema.NonEmptyString, attempt: natural }),
  asOf: timestamp,
  before: reading,
  after: Schema.Union([reading, closing]),
  pagesBefore: natural,
  pagesAfter: natural,
  retryAt: Schema.NullOr(timestamp),
  physical: Schema.Array(physical).check(Schema.isMaxLength(4)),
  closed: Schema.NullOr(
    Schema.Struct({
      directory: Schema.Array(Schema.Unknown),
      yards: Schema.Array(
        Schema.Struct({
          slug: Schema.NonEmptyString,
          changed: Schema.Boolean,
          windows: Schema.Record(Schema.String, Schema.Unknown),
        }),
      ),
      requests: natural,
    }),
  ),
});

export class InvalidArioOrdinary extends Schema.TaggedError<InvalidArioOrdinary>()(
  "InvalidArioOrdinary",
  { message: Schema.String },
) {}

const problem = (message: string) => new InvalidArioOrdinary({ message });

const error = (cause: unknown) =>
  problem(cause instanceof Error ? cause.message : "Invalid Ario checkpoint.");

export const arioOrdinaryPrefix = (release: ArioOrdinaryRelease) =>
  `archive/autorecycler/${release.day}/${release.legacyRunId}/`;

export const arioScopedCodes = roster.map(arioLocationCode);

export const arioVinDigest = (vehicles: readonly { vin: string }[]) =>
  hash(JSON.stringify(vehicles.map(({ vin }) => vin).sort()));

function exact(raw: Uint8Array, key: string, limit: number) {
  if (raw.length === 0 || raw.length > limit || hash(raw) !== key)
    throw Error("Ario archive object differs from its winning digest or size limit.");

  return new TextDecoder("utf-8", { fatal: true }).decode(raw);
}

function yardResult(
  source: NonNullable<typeof segment.Type.closed>,
  oracle: typeof yardOracle.Type,
  asOf: number,
  observedRanks: ReadonlyMap<string, readonly string[]>,
) {
  const config = roster.find((yard) => arioLocationCode(yard) === oracle.code);
  const archived = config && source.yards.find(({ slug }) => slug === config.slug);

  if (!config || !archived || archived.changed)
    throw Error("Ario pilot yard lacks an unchanged winning census: " + oracle.code);

  const actualKeys = [...observedRanks]
    .flatMap(([position, scope]) => (scope.includes(config.slug) ? [position] : []))
    .sort();

  if (JSON.stringify(actualKeys) !== JSON.stringify(Object.keys(archived.windows).sort()))
    throw Error("Ario archived windows differ from physically requested ranks: " + config.slug);

  const geo = arioOwner(config, decodeArioDirectory(source.directory));
  const ranks = Object.entries(archived.windows).filter(([position]) => position !== "closing");

  const windows = ranks
    .map(([offset, raw]) => window(config, Number(offset), decodeArioGroup(raw)))
    .sort((a, b) => a.offset - b.offset);

  const last = window(config, 0, decodeArioGroup(archived.windows.closing));
  const result = assessArioYard(config, geo, windows, last, null, asOf);

  if (
    result.selection !== "ario" ||
    result.vehicles.length !== oracle.accepted ||
    arioVinDigest(result.vehicles) !== oracle.vinSha256
  )
    throw Error("Ario pilot replay differs from its ordinary published membership: " + oracle.code);

  return { ...result, config, code: oracle.code };
}

function window(config: (typeof roster)[number], offset: number, group: ArioGroup) {
  const [value] = splitArioWindow([config], offset, group);

  if (!value) throw Error("Ario pilot rank checkpoint is absent.");

  return value;
}

function exactRank(attempt: typeof physical.Type, cursor: typeof reading.Type) {
  const offset = cursor.closing ? 0 : cursor.offset;
  const scope = ARIO_CUSTOMER_YARDS.filter(({ slug }) => attempt.yards.includes(slug));

  if (
    attempt.url !== rankUrl ||
    attempt.offset !== offset ||
    !scope.length ||
    JSON.stringify(scope.map(({ slug }) => slug)) !== JSON.stringify(attempt.yards)
  )
    throw Error("Ario rank request differs from its physical yard or offset claim.");

  const request = nativeAutoRecyclerRequest(
    {
      kind: "ranks",
      phase: cursor.closing ? "closing" : offset === 0 ? "opening" : "continuation",
      offset,
      yards: scope,
    },
    "sb_publishable_local_proof",
    attempt.sentAt,
  );

  if (request.method !== "POST" || hash(request.init.body) !== attempt.requestSha256)
    throw Error("Ario grouped request body differs from its ordinary wire digest.");
}

function observeGet(attempt: typeof physical.Type) {
  if (
    attempt.offset !== null ||
    attempt.yards.length ||
    attempt.requestSha256 !== hash("") ||
    (attempt.url !== bootstrap && attempt.url !== directoryUrl && !bundle.test(attempt.url))
  )
    throw Error("Ario attempt uses an unexpected GET route or body.");
}

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(manifest));
const decodeSegment = Schema.decodeUnknownSync(Schema.fromJsonString(segment));

export function replayArioOrdinary(
  release: ArioOrdinaryRelease,
  raw: Uint8Array,
  read: (digest: string) => Effect.Effect<Uint8Array, InvalidArioOrdinary>,
) {
  return Effect.gen(function* () {
    const oracle = yield* Effect.try({
      try: () => {
        const value = decodeManifest(exact(raw, release.manifest, 16384), {
          onExcessProperty: "error",
        });

        const codes = value.yards.map(({ code }) => code).sort();

        if (
          value.day !== release.day ||
          value.legacyRunId !== release.legacyRunId ||
          release.legacyRunId === release.runId ||
          value.sourceRunId !== `${release.legacyRunId}:autorecycler` ||
          autoRecyclerDay(value.startedAt) !== release.day ||
          value.startedAt > value.publishedAt ||
          (value.commitStartedAt !== undefined &&
            (value.commitStartedAt < value.startedAt ||
              value.commitStartedAt > value.publishedAt)) ||
          JSON.stringify(codes) !== JSON.stringify([...arioScopedCodes].sort())
        )
          throw Error("Ario archive differs from its scope, winning source run or ordinary clock.");

        return value;
      },
      catch: error,
    });

    let last: typeof segment.Type | undefined;
    let receivedAt = 0;
    let directoryRead = false;
    let rateLimited = 0;
    let http429Responses = 0;
    let attempts = 0;
    const rolling: number[] = [];
    const steps = new Set<string>();
    const observedRanks = new Map<string, readonly string[]>();

    for (const digest of oracle.checkpoints) {
      const bytes = yield* read(digest);
      last = yield* Effect.try({
        try: () => {
          const step = decodeSegment(exact(bytes, digest, 16 * 1024 * 1024), {
            onExcessProperty: "error",
          });

          if (
            step.step.runId !== release.legacyRunId ||
            !step.step.attempt ||
            steps.has(step.step.stepId) ||
            autoRecyclerDay(step.asOf) !== release.day ||
            step.asOf < oracle.startedAt ||
            step.before.sha256 === step.after.sha256 ||
            step.retryAt !== (step.after.phase === "ario-read" ? step.after.retryAt : null) ||
            (step.after.phase === "ario") !== (step.closed !== null) ||
            (last &&
              (last.after.phase !== "ario-read" ||
                JSON.stringify(last.after) !== JSON.stringify(step.before) ||
                last.pagesAfter !== step.pagesBefore ||
                last.asOf !== step.asOf)) ||
            (!last &&
              (step.before.offset !== 0 || step.before.closing || step.before.retryAt !== null))
          )
            throw Error("Ario archive has a missing, repeated or unordered winning checkpoint.");

          let rankSuccess = false;
          let limited = false;

          for (const attempt of step.physical) {
            if (
              attempt.sentAt < step.asOf ||
              attempt.sentAt < (step.before.retryAt ?? 0) ||
              attempt.receivedAt < attempt.sentAt ||
              (attempt.finishedAt !== null && attempt.finishedAt < attempt.receivedAt) ||
              attempt.receivedAt > oracle.publishedAt ||
              (oracle.commitStartedAt !== undefined &&
                (attempt.finishedAt ?? attempt.receivedAt) > oracle.commitStartedAt) ||
              attempt.sentAt < receivedAt + 2200
            )
              throw Error("Ario physical send violates the ordinary wait or attempt clock.");

            while (rolling.length && attempt.sentAt >= (rolling[0] ?? 0) + 3601000) rolling.shift();

            if (rolling.length >= 48)
              throw Error("Ario wire claims exceed the shared rolling limit.");
            rolling.push(attempt.sentAt);
            receivedAt = attempt.receivedAt;
            attempts++;

            if (limited || rankSuccess)
              throw Error("Ario archive contains a send after the checkpoint outcome.");

            if (attempt.status === 429) http429Responses++;

            if (attempt.status === 429 && !attempt.challenge) {
              limited = true;
              rateLimited++;
            }

            if (attempt.method === "GET") {
              observeGet(attempt);
              directoryRead ||=
                attempt.url === directoryUrl && attempt.status === 200 && !attempt.challenge;
            } else {
              exactRank(attempt, step.before);
              rankSuccess = attempt.status === 200 && !attempt.challenge;

              if (rankSuccess) {
                const position = step.before.closing ? "closing" : String(step.before.offset);

                if (observedRanks.has(position))
                  throw Error("Ario archive repeats an accepted rank.");
                observedRanks.set(position, attempt.yards);
              }
            }
          }

          if (
            step.pagesAfter !== step.pagesBefore + Number(rankSuccess) ||
            (rankSuccess && (!directoryRead || step.retryAt !== null)) ||
            (limited && (step.retryAt === null || step.retryAt <= receivedAt)) ||
            (step.retryAt !== null &&
              (step.after.phase !== "ario-read" ||
                step.after.offset !== step.before.offset ||
                step.after.closing !== step.before.closing ||
                step.retryAt <= (step.before.retryAt ?? 0))) ||
            (step.after.phase === "ario" && (!step.before.closing || !rankSuccess)) ||
            (step.after.phase === "ario-read" &&
              rankSuccess &&
              (step.before.closing || step.after.offset !== step.before.offset + 100))
          )
            throw Error("Ario result cannot establish a closed rank window or its retry boundary.");

          steps.add(step.step.stepId);

          return step;
        },
        catch: error,
      });
    }

    const closed = last?.closed;

    if (
      !last ||
      !closed ||
      closed.requests !== attempts ||
      !directoryRead ||
      closed.yards.length !== roster.length ||
      closed.directory.length !== roster.length
    )
      return yield* problem("Ario ordinary receipts lack a complete scoped closing checkpoint.");

    const asOf = last.asOf;

    const yards = yield* Effect.try({
      try: () => oracle.yards.map((yard) => yardResult(closed, yard, asOf, observedRanks)),
      catch: error,
    });

    return { oracle, yards, attempts, rateLimited, http429Responses };
  });
}
