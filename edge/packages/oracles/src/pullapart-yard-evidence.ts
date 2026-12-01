import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { decodeLines, failReplay } from "./pullapart-replay-files.ts";

// Independent roster from the SHA-pinned November 30 production directory.
export const yardCodes =
  "3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 24 25 27 29 30 33 34 35 36 37 38 39 40 41 42 43".split(
    " ",
  );

const source = Schema.Literal("pullapart");
const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));
const time = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const id = Schema.NonEmptyString;

const manifest = Schema.Struct({
  version: Schema.Literal(1),
  source,
  day,
  tursoSnapshot: sha,
  tursoPublication: sha,
  planetscaleSnapshot: sha,
  planetscalePublication: sha,
});

const snapshot = Schema.Struct({
  database: Schema.Literals(["turso", "planetscale"]),
  source,
  latestRunId: id,
  publishedAt: time,
  capturedAt: time,
  closureSha256: Schema.NullOr(sha),
  acceptedVehicles: Schema.Natural,
  visibleByYard: Schema.Record(Schema.String, Schema.Natural),
});

const vehicle = Schema.Struct({
  source,
  vin: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9]+$/u)),
  locationCode: id,
  missingSinceAt: Schema.NullOr(time),
  missingRunCount: Schema.Natural,
});

const legacy = Schema.Struct({
  run: Schema.Struct({
    id,
    source,
    status: Schema.Literal("success"),
    inventory_outcome: Schema.Literal("published"),
    started_at: time,
    inventory_published_at: time,
  }),
  sourceRun: Schema.Struct({
    id,
    run_id: id,
    source,
    status: Schema.Literal("success"),
    acceptance_status: Schema.Literal("accepted"),
    unique_vehicles: Schema.Natural,
  }),
  checks: Schema.Array(
    Schema.Struct({
      source,
      location_code: id,
      outcome: Schema.Literal("fetched"),
      reported_run_id: id,
      last_checked_run_id: id,
    }),
  ),
});

// The native Workflow's publish-source step returns this receipt after its transaction commits.
const native = Schema.Struct({
  runId: id,
  day,
  startedAt: time,
  rosterDigest: sha,
  digest: sha,
  committedAt: time,
  accepted: Schema.Natural,
  observed: Schema.Natural,
  yards: Schema.Literal(35),
});

export function completeRoster(codes: readonly string[]) {
  const found = new Set(codes);

  return (
    codes.length === yardCodes.length &&
    found.size === yardCodes.length &&
    yardCodes.every((code) => found.has(code))
  );
}

function readPinned(directory: string, name: string, digest: string) {
  return Effect.tryPromise({
    try: async () => {
      const bytes = await Bun.file(join(directory, name)).bytes();

      if (createHash("sha256").update(bytes).digest("hex") !== digest) throw Error();

      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    },
    catch: () =>
      failReplay(
        "Missing, unreadable or mismatched " +
          name +
          ". Restore the file bound by the independently retained manifest hash.",
      ),
  });
}

function decodeJson<T>(schema: Schema.ConstraintDecoder<T, never>, text: string) {
  return Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text, {
    onExcessProperty: "error",
  }).pipe(
    Effect.mapError(() =>
      failReplay(
        "Unexpected Pull-A-Part snapshot header or publication fields. Check the input contract.",
      ),
    ),
  );
}

export type Membership = ReadonlyMap<string, ReadonlySet<string>>;

export const groupVehicles = Effect.fnUntraced(function* (
  rows: readonly { vin: string; locationCode: string }[],
  expected: Readonly<Record<string, number>>,
) {
  if (!completeRoster(Object.keys(expected)))
    return yield* failReplay("Database snapshot lacks the exact 35-yard roster.");
  const groups = new Map(yardCodes.map((code) => [code, new Set<string>()]));
  const seen = new Set<string>();

  for (const row of rows) {
    const group = groups.get(row.locationCode);

    if (!group || seen.has(row.vin))
      return yield* failReplay("Duplicate VIN or unexpected yard in Pull-A-Part inventory.");
    seen.add(row.vin);
    group.add(row.vin);
  }

  if (yardCodes.some((code) => groups.get(code)?.size !== expected[code]))
    return yield* failReplay(
      "Visible VIN rows differ from the independent per-yard database counts.",
    );

  return groups;
});

const openSnapshot = Effect.fnUntraced(function* (
  directory: string,
  database: "turso" | "planetscale",
  digest: string,
) {
  const text = yield* readPinned(directory, database + ".ndjson", digest);
  const newline = text.indexOf("\n");

  if (newline < 0) return yield* failReplay("Missing database snapshot header.");
  const header = yield* decodeJson(snapshot, text.slice(0, newline));

  if (header.database !== database || header.capturedAt < header.publishedAt)
    return yield* failReplay("Database role or capture time differs from its publication.");
  const tail = text.slice(newline + 1);

  if (!tail.trim())
    return yield* failReplay("The source snapshot contains no raw visible vehicle rows.");
  const rows = yield* decodeLines(tail, vehicle);

  if (rows.some((v) => (v.missingSinceAt === null) !== (v.missingRunCount === 0)))
    return yield* failReplay("Inconsistent retained absence state in database vehicle rows.");

  return { header, groups: yield* groupVehicles(rows, header.visibleByYard) };
});

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const openLivePair = Effect.fnUntraced(function* (directory: string, pin: string) {
  const seal = yield* decodeJson(manifest, yield* readPinned(directory, "manifest.json", pin));
  const old = yield* openSnapshot(directory, "turso", seal.tursoSnapshot);
  const candidate = yield* openSnapshot(directory, "planetscale", seal.planetscaleSnapshot);

  const { run, sourceRun, checks } = yield* decodeJson(
    legacy,
    yield* readPinned(directory, "turso-publication.json", seal.tursoPublication),
  );

  const release = yield* decodeJson(
    native,
    yield* readPinned(directory, "planetscale-publication.json", seal.planetscalePublication),
  );

  if (
    run.id !== old.header.latestRunId ||
    sourceRun.run_id !== run.id ||
    sourceRun.id !== run.id + ":pullapart" ||
    old.header.acceptedVehicles !== sourceRun.unique_vehicles ||
    old.header.closureSha256 !== null ||
    run.inventory_published_at !== old.header.publishedAt ||
    run.started_at > old.header.publishedAt ||
    utcDay(run.started_at) !== seal.day ||
    utcDay(old.header.publishedAt) !== seal.day ||
    !completeRoster(checks.map((y) => y.location_code)) ||
    checks.some((y) => y.reported_run_id !== run.id || y.last_checked_run_id !== run.id)
  )
    return yield* failReplay(
      "The Turso snapshot lacks a matching successful same-day source publication and 35 fetched yards.",
    );

  if (
    release.day !== seal.day ||
    release.runId !== "pullapart-live-" + seal.day ||
    release.runId !== candidate.header.latestRunId ||
    release.runId === run.id ||
    release.digest !== candidate.header.closureSha256 ||
    release.committedAt !== candidate.header.publishedAt ||
    release.startedAt > release.committedAt ||
    utcDay(release.startedAt) !== seal.day ||
    utcDay(release.committedAt) !== seal.day ||
    candidate.header.acceptedVehicles !== release.accepted ||
    release.observed !== release.accepted
  )
    return yield* failReplay(
      "The PlanetScale snapshot differs from its same-day live Pull-A-Part Workflow publication.",
    );

  return {
    day: seal.day,
    old: old.groups,
    candidate: candidate.groups,
    legacyRunId: run.id,
    candidateRunId: release.runId,
  };
});
